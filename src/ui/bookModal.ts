import { buildBook, DEFAULT_BOOK_OPTIONS } from '../engine/bookBuilder';
import { formatBytes } from '../engine/formatDetect';
import type { ConversionWorkerPool } from '../engine/workerPool';
import type {
  BookBuildResult,
  BookCoverMode,
  BookDirection,
  BookFormat,
  BookLayout,
  BookMarginPreset,
  BookOptions,
  BookPaperColor,
  ConversionOptions,
  FileItem,
  InputFormat,
  PdfPageSize,
  StitchDirection,
} from '../types/converter';

export interface OpenBookModalParams {
  getItems: () => FileItem[];
  onReorder: (fromIdx: number, toIdx: number) => void;
  onRotate: (id: string) => void;
  onRemove: (id: string) => void;
  onSortNatural: () => void;
  onReverse: () => void;
  workerPool: ConversionWorkerPool;
  conversionOptions: ConversionOptions;
  supportsFileShare: boolean;
  onToast: (msg: string) => void;
  onHaptic?: (pattern?: number | number[]) => void;
}

interface PreviewPage {
  kind: 'title-page' | 'item';
  item?: FileItem;
  itemIndex?: number;
  isCover: boolean;
  pageNumber: number | null; // 1-based content page number (null for cover)
  label: string;
}

interface PreviewSheet {
  pages: PreviewPage[];
  isSpread: boolean;
}

const BROWSER_PREVIEWABLE_INPUTS = new Set<InputFormat>([
  'png',
  'jpeg',
  'webp',
  'avif',
  'gif',
  'bmp',
  'svg',
  'ico',
]);

let activeCloseBookModal: (() => void) | null = null;
let persistedBookOptions: BookOptions | null = null;
let persistedCbzImageFormat: 'jpeg' | 'webp' | 'png' = 'jpeg';
let persistedStitchImageFormat: 'jpeg' | 'webp' | 'png' = 'webp';

function getInitialBookOptions(): BookOptions {
  if (!persistedBookOptions) {
    persistedBookOptions = {
      ...DEFAULT_BOOK_OPTIONS,
      title: DEFAULT_BOOK_OPTIONS.title || 'My Photo Book',
    };
  }
  return persistedBookOptions;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatCode(fmt: string): string {
  if (fmt === 'jpeg') return 'JPG';
  if (fmt === 'unknown') return 'IMG';
  return fmt.toUpperCase();
}

function setVisible(el: HTMLElement | null, visible: boolean): void {
  if (!el) return;
  el.style.display = visible ? '' : 'none';
}

function triggerDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

function canShareFile(file: File): boolean {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof navigator.canShare !== 'function'
  ) {
    return false;
  }
  try {
    return navigator.canShare({ files: [file] });
  } catch {
    return false;
  }
}

function getPaperInkColor(paper: BookPaperColor): string {
  return paper === '#11141a' ? '#eef2f7' : '#161920';
}

function getPaperMutedInk(paper: BookPaperColor): string {
  return paper === '#11141a' ? 'rgba(238, 242, 247, 0.62)' : 'rgba(22, 25, 32, 0.56)';
}

function getPaperRuleColor(paper: BookPaperColor): string {
  return paper === '#11141a' ? 'rgba(238, 242, 247, 0.22)' : 'rgba(22, 25, 32, 0.16)';
}

function getMarginPx(margin: BookMarginPreset): number {
  switch (margin) {
    case 'none':
      return 0;
    case 'tight':
      return 8;
    case 'classic':
      return 16;
    case 'wide':
      return 26;
  }
}

function getEffectiveAspect(item: FileItem): number {
  if (!item.width || !item.height) return 3 / 4;
  const rotated = item.rotation === 90 || item.rotation === 270;
  const w = rotated ? item.height : item.width;
  const h = rotated ? item.width : item.height;
  return Math.max(0.45, Math.min(2.2, w / h));
}

function getPageAspectRatio(opts: BookOptions, page?: PreviewPage): number {
  if (opts.format === 'pdf') {
    if (opts.pageSize === 'a4' || opts.pageSize === 'a5') {
      return 210 / 297;
    }
    if (opts.pageSize === 'letter') {
      return 8.5 / 11;
    }
    if (page?.kind === 'item' && page.item) {
      return getEffectiveAspect(page.item);
    }
    return 3 / 4;
  }
  if (page?.kind === 'item' && page.item) {
    return getEffectiveAspect(page.item);
  }
  return 3 / 4;
}

function buildPreviewModel(items: FileItem[], opts: BookOptions): {
  pages: PreviewPage[];
  sheets: PreviewSheet[];
  contentTotal: number;
} {
  const pages: PreviewPage[] = [];

  if (opts.coverMode === 'title-page') {
    pages.push({
      kind: 'title-page',
      isCover: true,
      pageNumber: null,
      label: 'Cover',
    });
  }

  let contentCounter = 0;
  items.forEach((item, idx) => {
    const isCover = opts.coverMode === 'first-image' && idx === 0;
    let pageNumber: number | null = null;
    if (!isCover) {
      contentCounter += 1;
      pageNumber = contentCounter;
    }
    pages.push({
      kind: 'item',
      item,
      itemIndex: idx,
      isCover,
      pageNumber,
      label: isCover ? 'Cover' : `Page ${pageNumber}`,
    });
  });

  const supportsSpread =
    opts.layout === 'spread-2up' && (opts.format === 'pdf' || opts.format === 'epub');
  const sheets: PreviewSheet[] = [];

  if (!supportsSpread) {
    for (const p of pages) {
      sheets.push({ pages: [p], isSpread: false });
    }
  } else {
    let i = 0;
    if (pages[0]?.isCover) {
      sheets.push({ pages: [pages[0]], isSpread: false });
      i = 1;
    }
    while (i < pages.length) {
      const first = pages[i];
      const second = pages[i + 1];
      if (second) {
        sheets.push({ pages: [first, second], isSpread: true });
        i += 2;
      } else {
        sheets.push({ pages: [first], isSpread: true });
        i += 1;
      }
    }
  }

  return { pages, sheets, contentTotal: contentCounter };
}

function describeSheet(sheet: PreviewSheet | undefined, totalPages: number): string {
  if (!sheet || sheet.pages.length === 0) return 'No pages';
  if (sheet.pages.length === 1) {
    const p = sheet.pages[0];
    if (p.isCover) return 'Cover';
    return `Page ${p.pageNumber ?? 1} / ${Math.max(1, totalPages)}`;
  }
  const first = sheet.pages[0];
  const second = sheet.pages[1];
  const n1 = first.pageNumber ?? 1;
  const n2 = second.pageNumber ?? n1 + 1;
  return `Pages ${n1}–${n2} / ${Math.max(1, totalPages)}`;
}

function describePreviewSummary(items: FileItem[], opts: BookOptions): string {
  if (opts.format === 'stitch') {
    const dirMap: Record<StitchDirection, string> = {
      vertical: 'Vertical Strip',
      horizontal: 'Horizontal Strip',
      'grid-2': '2-Column Grid',
      'grid-3': '3-Column Grid',
    };
    return `${dirMap[opts.stitchDirection]} · ${items.length} ${items.length === 1 ? 'image' : 'images'} · ${opts.stitchGap}px gap`;
  }

  const parts: string[] = [];
  if (opts.format === 'pdf') {
    const sz =
      opts.pageSize === 'fit'
        ? 'Fit'
        : opts.pageSize === 'letter'
          ? 'US Letter'
          : opts.pageSize.toUpperCase();
    parts.push(sz);
  } else if (opts.format === 'epub') {
    parts.push('EPUB 3.0 Fixed');
  } else if (opts.format === 'cbz') {
    parts.push('CBZ Archive');
  }

  if (opts.format === 'pdf' || opts.format === 'epub') {
    parts.push(opts.layout === 'spread-2up' ? '2-Up Spread' : 'Single Page');
  }
  parts.push(opts.direction === 'rtl' ? 'RTL (Right → Left)' : 'LTR');
  if (opts.format === 'pdf' || opts.format === 'epub') {
    const paperName =
      opts.paperColor === '#faf6ee'
        ? 'Warm Cream'
        : opts.paperColor === '#11141a'
          ? 'Obsidian'
          : 'White Paper';
    parts.push(paperName);
  }
  return parts.join(' · ');
}

/**
 * Opens the interactive Book & Merge Studio modal for compiling queued images & PDF pages
 * into a PDF Book, EPUB 3.0 e-book, CBZ comic archive, or Stitched Long Image.
 */
export function openBookModal(params: OpenBookModalParams): void {
  if (activeCloseBookModal) {
    activeCloseBookModal();
    activeCloseBookModal = null;
  }

  const bookOptions = getInitialBookOptions();
  const previewObjectUrls = new Map<string, string>();
  let currentSheetIdx = 0;
  let isBuilding = false;
  let lastBuiltResult: BookBuildResult | null = null;
  let closed = false;

  const getPreviewUrl = (item: FileItem): string | null => {
    if (item.thumbUrl) return item.thumbUrl;
    const cached = previewObjectUrls.get(item.id);
    if (cached) return cached;
    if (BROWSER_PREVIEWABLE_INPUTS.has(item.detectedFormat)) {
      const url = URL.createObjectURL(item.file);
      previewObjectUrls.set(item.id, url);
      return url;
    }
    return null;
  };

  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop book-modal-backdrop';
  backdrop.id = 'book-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'book-modal-title');

  const card = document.createElement('div');
  card.className = 'modal-card book-modal-card';

  card.innerHTML = `
    <div class="modal-head book-modal-head">
      <div class="book-modal-title-wrap">
        <div class="book-modal-icon" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20" />
          </svg>
        </div>
        <h2 class="modal-title" id="book-modal-title">Book &amp; Merge Studio</h2>
        <span class="badge mono" id="book-page-count-badge">0 pages</span>
      </div>
      <button type="button" id="book-close-btn" class="btn btn-ghost btn-sm" aria-label="Close Book Studio">
        Close (Esc)
      </button>
    </div>

    <div class="book-studio-body">
      <aside class="book-settings-pane" aria-label="Book configuration">
        <div class="book-format-tabs" role="tablist" aria-label="Output book format">
          <button type="button" role="tab" id="book-fmt-pdf" data-book-format="pdf" class="book-format-tab">
            <span class="book-tab-title">PDF Book</span>
            <span class="book-tab-ext mono">.pdf</span>
          </button>
          <button type="button" role="tab" id="book-fmt-epub" data-book-format="epub" class="book-format-tab">
            <span class="book-tab-title">EPUB E-Book</span>
            <span class="book-tab-ext mono">.epub</span>
          </button>
          <button type="button" role="tab" id="book-fmt-cbz" data-book-format="cbz" class="book-format-tab">
            <span class="book-tab-title">CBZ Comic</span>
            <span class="book-tab-ext mono">.cbz</span>
          </button>
          <button type="button" role="tab" id="book-fmt-stitch" data-book-format="stitch" class="book-format-tab">
            <span class="book-tab-title">Stitch Image</span>
            <span class="book-tab-ext mono">Strip/Grid</span>
          </button>
        </div>

        <div class="book-config-scroll">
          <div class="book-config-section">
            <div class="book-meta-grid">
              <div class="field-group">
                <label for="book-title" id="book-title-label">Book Title</label>
                <input
                  type="text"
                  id="book-title"
                  class="text-input"
                  maxlength="120"
                  placeholder="My Photo Book"
                  value="${escapeHtml(bookOptions.title)}"
                />
              </div>
              <div class="field-group" id="book-author-group">
                <label for="book-author">Author</label>
                <input
                  type="text"
                  id="book-author"
                  class="text-input"
                  maxlength="100"
                  placeholder="Optional"
                  value="${escapeHtml(bookOptions.author)}"
                />
              </div>
            </div>
          </div>

          <div class="book-config-section" id="book-layout-section">
            <div class="book-two-col">
              <div class="field-group" id="book-page-size-group">
                <label for="book-page-size">Page Size</label>
                <select id="book-page-size" class="select-input">
                  <option value="a4">A4 (210 × 297 mm)</option>
                  <option value="a5">A5 (148 × 210 mm)</option>
                  <option value="letter">US Letter (8.5 × 11 in)</option>
                  <option value="fit">Fit to Image (Exact)</option>
                </select>
              </div>
              <div class="field-group" id="book-cover-mode-group">
                <label for="book-cover-mode">Cover</label>
                <select id="book-cover-mode" class="select-input">
                  <option value="first-image">First Photo Cover</option>
                  <option value="title-page">Generated Title Page</option>
                  <option value="none">No Cover</option>
                </select>
              </div>
            </div>

            <div class="book-two-col" id="book-seg-row">
              <div class="field-group" id="book-layout-group">
                <label>Page Layout</label>
                <div class="segmented book-segmented-2" role="group" aria-label="Page layout">
                  <button type="button" id="book-layout-single" data-layout="single">Single</button>
                  <button type="button" id="book-layout-spread" data-layout="spread-2up">2-Up Spread</button>
                </div>
              </div>
              <div class="field-group" id="book-direction-group">
                <label>Reading Order</label>
                <div class="segmented book-segmented-2" role="group" aria-label="Reading direction">
                  <button type="button" id="book-dir-ltr" data-direction="ltr">LTR →</button>
                  <button type="button" id="book-dir-rtl" data-direction="rtl">← RTL</button>
                </div>
              </div>
            </div>

            <div class="book-two-col" id="book-margin-paper-row">
              <div class="field-group" id="book-margin-group">
                <label for="book-margin">Margins</label>
                <select id="book-margin" class="select-input">
                  <option value="none">None (Full Bleed)</option>
                  <option value="tight">Tight</option>
                  <option value="classic">Classic</option>
                  <option value="wide">Wide Gallery</option>
                </select>
              </div>
              <div class="field-group" id="book-paper-group">
                <label>Paper Tint</label>
                <div class="book-paper-swatches" role="group" aria-label="Paper tint">
                  <button type="button" id="book-paper-white" class="paper-swatch" data-paper="#ffffff" title="White Paper">
                    <span class="paper-dot" style="background: #ffffff;"></span>
                    <span>White</span>
                  </button>
                  <button type="button" id="book-paper-cream" class="paper-swatch" data-paper="#faf6ee" title="Warm Cream">
                    <span class="paper-dot" style="background: #faf6ee;"></span>
                    <span>Cream</span>
                  </button>
                  <button type="button" id="book-paper-dark" class="paper-swatch" data-paper="#11141a" title="Obsidian Dark">
                    <span class="paper-dot" style="background: #11141a;"></span>
                    <span>Dark</span>
                  </button>
                </div>
              </div>
            </div>

            <div class="toggle-row" id="book-page-numbers-row">
              <div class="toggle-text">
                <label class="toggle-title" for="book-page-numbers">Page Numbers</label>
                <span class="toggle-desc">Centered footer numbers (skipped on cover)</span>
              </div>
              <label class="switch">
                <input type="checkbox" id="book-page-numbers" />
                <span class="switch-track"></span>
              </label>
            </div>
          </div>

          <div class="book-config-section" id="book-stitch-section" style="display: none;">
            <div class="book-two-col">
              <div class="field-group">
                <label for="book-stitch-dir">Stitch Layout</label>
                <select id="book-stitch-dir" class="select-input">
                  <option value="vertical">Vertical Strip (Top → Bottom)</option>
                  <option value="horizontal">Horizontal Strip (Left → Right)</option>
                  <option value="grid-2">2-Column Grid</option>
                  <option value="grid-3">3-Column Grid</option>
                </select>
              </div>
              <div class="field-group">
                <label for="book-stitch-bg">Canvas Background</label>
                <div class="book-color-inline">
                  <input type="color" id="book-stitch-bg" class="color-input" />
                  <span class="mono section-hint" id="book-stitch-bg-hex">#FFFFFF</span>
                </div>
              </div>
            </div>

            <div class="control-row">
              <div class="control-label-row">
                <label for="book-stitch-gap">Spacing Gap</label>
                <span class="control-value" id="book-stitch-gap-val">0 px</span>
              </div>
              <input type="range" id="book-stitch-gap" min="0" max="48" step="2" />
            </div>

            <div class="toggle-row">
              <div class="toggle-text">
                <label class="toggle-title" for="book-stitch-match">Match Dimension Size</label>
                <span class="toggle-desc">Normalize widths (vertical/grid) or heights (horizontal)</span>
              </div>
              <label class="switch">
                <input type="checkbox" id="book-stitch-match" />
                <span class="switch-track"></span>
              </label>
            </div>
          </div>

          <div class="book-config-section" id="book-encoding-section">
            <div class="book-two-col">
              <div class="field-group" id="book-img-format-group" style="display: none;">
                <label for="book-img-format">Image Format</label>
                <select id="book-img-format" class="select-input">
                  <option value="jpeg">JPEG (.jpg)</option>
                  <option value="webp">WebP (.webp)</option>
                  <option value="png">PNG (.png · Lossless)</option>
                </select>
              </div>
              <div class="field-group" id="book-max-edge-group">
                <label for="book-max-edge">Max Page Edge</label>
                <select id="book-max-edge" class="select-input">
                  <option value="0">Original Resolution</option>
                  <option value="1600">1600 px · E-Reader</option>
                  <option value="2400">2400 px · Print / Retina</option>
                </select>
              </div>
            </div>

            <div class="control-row" id="book-quality-row">
              <div class="control-label-row">
                <label for="book-quality">Image Quality</label>
                <span class="control-value" id="book-quality-val">85%</span>
              </div>
              <input type="range" id="book-quality" min="30" max="100" step="1" />
            </div>

            <div class="toggle-row" id="book-lossless-row">
              <div class="toggle-text">
                <label class="toggle-title" for="book-lossless">Lossless PDF Embed</label>
                <span class="toggle-desc">FlateDecode RGB (larger file, zero JPEG artifacts)</span>
              </div>
              <label class="switch">
                <input type="checkbox" id="book-lossless" />
                <span class="switch-track"></span>
              </label>
            </div>
          </div>

          <div class="book-config-section book-strip-section">
            <div class="book-strip-head">
              <span class="section-title">Page Order</span>
              <div class="book-strip-tools">
                <button type="button" id="book-strip-sort-btn" class="btn btn-ghost btn-xs">Sort 1→9</button>
                <button type="button" id="book-strip-reverse-btn" class="btn btn-ghost btn-xs">Reverse</button>
              </div>
            </div>
            <ul class="book-page-strip" id="book-page-strip"></ul>
          </div>
        </div>
      </aside>

      <section class="book-preview-pane" aria-label="Interactive Book Reader Preview">
        <div class="book-preview-bar">
          <span class="section-title" id="book-preview-heading">Book Reader Preview</span>
          <span class="section-hint mono" id="book-preview-summary"></span>
        </div>

        <div class="book-reader-stage" id="book-reader-stage" tabindex="0" aria-label="Book page preview stage"></div>

        <div class="book-reader-nav" id="book-reader-nav">
          <button type="button" id="book-prev-btn" class="btn btn-sm">← Prev</button>
          <div class="book-scrubber-wrap">
            <span class="book-page-indicator mono" id="book-page-indicator">Cover</span>
            <input
              type="range"
              id="book-page-scrubber"
              class="book-scrubber"
              min="0"
              max="0"
              step="1"
              value="0"
              aria-label="Jump to page or spread"
            />
          </div>
          <button type="button" id="book-next-btn" class="btn btn-sm">Next →</button>
        </div>
      </section>
    </div>

    <div class="modal-foot book-modal-foot">
      <div class="book-build-status-wrap">
        <span class="book-build-status mono" id="book-build-status">Ready to build locally</span>
        <div class="book-build-progress-track" id="book-build-progress-track" style="display: none;">
          <div class="book-build-progress-fill" id="book-build-progress-fill" style="width: 0%;"></div>
        </div>
      </div>
      <div class="book-foot-actions">
        <button type="button" id="book-share-btn" class="btn btn-mint" style="display: none;">
          Share / Save
        </button>
        <button type="button" id="book-export-btn" class="btn btn-primary">
          Build &amp; Download Book
        </button>
      </div>
    </div>
  `;

  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  // ---- DOM Queries ----
  const pageCountBadge = card.querySelector<HTMLElement>('#book-page-count-badge')!;
  const closeBtn = card.querySelector<HTMLButtonElement>('#book-close-btn')!;
  const titleInput = card.querySelector<HTMLInputElement>('#book-title')!;
  const titleLabel = card.querySelector<HTMLLabelElement>('#book-title-label')!;
  const authorGroup = card.querySelector<HTMLElement>('#book-author-group')!;
  const authorInput = card.querySelector<HTMLInputElement>('#book-author')!;

  const layoutSection = card.querySelector<HTMLElement>('#book-layout-section')!;
  const pageSizeGroup = card.querySelector<HTMLElement>('#book-page-size-group')!;
  const pageSizeSelect = card.querySelector<HTMLSelectElement>('#book-page-size')!;
  const coverModeGroup = card.querySelector<HTMLElement>('#book-cover-mode-group')!;
  const coverModeSelect = card.querySelector<HTMLSelectElement>('#book-cover-mode')!;
  const layoutGroup = card.querySelector<HTMLElement>('#book-layout-group')!;
  const layoutSingleBtn = card.querySelector<HTMLButtonElement>('#book-layout-single')!;
  const layoutSpreadBtn = card.querySelector<HTMLButtonElement>('#book-layout-spread')!;
  const dirLtrBtn = card.querySelector<HTMLButtonElement>('#book-dir-ltr')!;
  const dirRtlBtn = card.querySelector<HTMLButtonElement>('#book-dir-rtl')!;
  const marginPaperRow = card.querySelector<HTMLElement>('#book-margin-paper-row')!;
  const marginGroup = card.querySelector<HTMLElement>('#book-margin-group')!;
  const marginSelect = card.querySelector<HTMLSelectElement>('#book-margin')!;
  const paperGroup = card.querySelector<HTMLElement>('#book-paper-group')!;
  const pageNumbersRow = card.querySelector<HTMLElement>('#book-page-numbers-row')!;
  const pageNumbersInput = card.querySelector<HTMLInputElement>('#book-page-numbers')!;

  const stitchSection = card.querySelector<HTMLElement>('#book-stitch-section')!;
  const stitchDirSelect = card.querySelector<HTMLSelectElement>('#book-stitch-dir')!;
  const stitchBgInput = card.querySelector<HTMLInputElement>('#book-stitch-bg')!;
  const stitchBgHex = card.querySelector<HTMLElement>('#book-stitch-bg-hex')!;
  const stitchGapInput = card.querySelector<HTMLInputElement>('#book-stitch-gap')!;
  const stitchGapVal = card.querySelector<HTMLElement>('#book-stitch-gap-val')!;
  const stitchMatchInput = card.querySelector<HTMLInputElement>('#book-stitch-match')!;

  const imgFormatGroup = card.querySelector<HTMLElement>('#book-img-format-group')!;
  const imgFormatSelect = card.querySelector<HTMLSelectElement>('#book-img-format')!;
  const maxEdgeGroup = card.querySelector<HTMLElement>('#book-max-edge-group')!;
  const maxEdgeSelect = card.querySelector<HTMLSelectElement>('#book-max-edge')!;
  const qualityRow = card.querySelector<HTMLElement>('#book-quality-row')!;
  const qualityInput = card.querySelector<HTMLInputElement>('#book-quality')!;
  const qualityVal = card.querySelector<HTMLElement>('#book-quality-val')!;
  const losslessRow = card.querySelector<HTMLElement>('#book-lossless-row')!;
  const losslessInput = card.querySelector<HTMLInputElement>('#book-lossless')!;

  const stripList = card.querySelector<HTMLUListElement>('#book-page-strip')!;
  const stripSortBtn = card.querySelector<HTMLButtonElement>('#book-strip-sort-btn')!;
  const stripReverseBtn = card.querySelector<HTMLButtonElement>('#book-strip-reverse-btn')!;

  const previewHeading = card.querySelector<HTMLElement>('#book-preview-heading')!;
  const previewSummary = card.querySelector<HTMLElement>('#book-preview-summary')!;
  const readerStage = card.querySelector<HTMLElement>('#book-reader-stage')!;
  const readerNav = card.querySelector<HTMLElement>('#book-reader-nav')!;
  const prevBtn = card.querySelector<HTMLButtonElement>('#book-prev-btn')!;
  const nextBtn = card.querySelector<HTMLButtonElement>('#book-next-btn')!;
  const pageIndicator = card.querySelector<HTMLElement>('#book-page-indicator')!;
  const pageScrubber = card.querySelector<HTMLInputElement>('#book-page-scrubber')!;

  const buildStatusEl = card.querySelector<HTMLElement>('#book-build-status')!;
  const buildProgressTrack = card.querySelector<HTMLElement>('#book-build-progress-track')!;
  const buildProgressFill = card.querySelector<HTMLElement>('#book-build-progress-fill')!;
  const shareBtn = card.querySelector<HTMLButtonElement>('#book-share-btn')!;
  const exportBtn = card.querySelector<HTMLButtonElement>('#book-export-btn')!;

  const invalidateBuild = (): void => {
    lastBuiltResult = null;
    if (!isBuilding) {
      const count = params.getItems().length;
      buildStatusEl.textContent =
        count > 0 ? 'Ready to build locally · 100% client-side' : 'Add at least 1 page to build';
      setVisible(buildProgressTrack, false);
    }
  };

  // ---- Sync Controls from State ----
  const syncControls = (): void => {
    const items = params.getItems();
    const fmt = bookOptions.format;

    pageCountBadge.textContent = `${items.length} ${items.length === 1 ? 'page' : 'pages'}`;

    // Tabs
    card.querySelectorAll<HTMLButtonElement>('.book-format-tab').forEach((tab) => {
      const active = tab.dataset.bookFormat === fmt;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    });

    const isPdf = fmt === 'pdf';
    const isEpub = fmt === 'epub';
    const isCbz = fmt === 'cbz';
    const isStitch = fmt === 'stitch';

    titleLabel.textContent = isStitch ? 'Output Filename' : 'Book Title';
    setVisible(authorGroup, !isStitch);

    setVisible(layoutSection, !isStitch);
    setVisible(pageSizeGroup, isPdf);
    setVisible(coverModeGroup, !isStitch);
    setVisible(layoutGroup, isPdf || isEpub);
    setVisible(marginPaperRow, isPdf || isEpub);
    setVisible(marginGroup, isPdf);
    setVisible(paperGroup, isPdf || isEpub);
    setVisible(pageNumbersRow, isPdf || isEpub);

    setVisible(stitchSection, isStitch);

    setVisible(imgFormatGroup, isCbz || isStitch);
    setVisible(maxEdgeGroup, !isStitch);
    setVisible(losslessRow, isPdf);

    // Sync form values
    pageSizeSelect.value = bookOptions.pageSize;
    coverModeSelect.value = bookOptions.coverMode;
    marginSelect.value = bookOptions.margin;
    pageNumbersInput.checked = bookOptions.showPageNumbers;

    layoutSingleBtn.classList.toggle('active', bookOptions.layout === 'single');
    layoutSpreadBtn.classList.toggle('active', bookOptions.layout === 'spread-2up');
    dirLtrBtn.classList.toggle('active', bookOptions.direction === 'ltr');
    dirRtlBtn.classList.toggle('active', bookOptions.direction === 'rtl');

    card.querySelectorAll<HTMLButtonElement>('.paper-swatch').forEach((swatch) => {
      const active = swatch.dataset.paper === bookOptions.paperColor;
      swatch.classList.toggle('active', active);
      swatch.setAttribute('aria-pressed', String(active));
    });

    stitchDirSelect.value = bookOptions.stitchDirection;
    stitchBgInput.value = bookOptions.stitchBackground;
    stitchBgHex.textContent = bookOptions.stitchBackground.toUpperCase();
    stitchGapInput.value = String(bookOptions.stitchGap);
    stitchGapVal.textContent = `${bookOptions.stitchGap} px`;
    stitchMatchInput.checked = bookOptions.stitchMatchSize;

    imgFormatSelect.value = bookOptions.imageFormat;
    maxEdgeSelect.value = String(bookOptions.maxPageEdge);
    qualityInput.value = String(bookOptions.quality);
    losslessInput.checked = bookOptions.lossless;

    const qualityDisabled =
      (isPdf && bookOptions.lossless) || ((isCbz || isStitch) && bookOptions.imageFormat === 'png');
    setVisible(qualityRow, !(isCbz || isStitch) || bookOptions.imageFormat !== 'png');
    qualityInput.disabled = qualityDisabled;
    qualityVal.textContent = qualityDisabled ? 'Lossless' : `${bookOptions.quality}%`;

    stripSortBtn.disabled = items.length < 2 || isBuilding;
    stripReverseBtn.disabled = items.length < 2 || isBuilding;

    setVisible(shareBtn, params.supportsFileShare);
    shareBtn.disabled = items.length === 0 || isBuilding;
    exportBtn.disabled = items.length === 0 || isBuilding;

    if (!isBuilding) {
      exportBtn.textContent = isStitch
        ? 'Build & Download Stitched Image'
        : fmt === 'pdf'
          ? 'Build & Download PDF Book'
          : fmt === 'epub'
            ? 'Build & Download EPUB'
            : 'Build & Download CBZ';
    }
  };

  // ---- Page Order Strip ----
  const renderPageStrip = (): void => {
    const items = params.getItems();
    const isStitch = bookOptions.format === 'stitch';
    const isFirstCover = !isStitch && bookOptions.coverMode === 'first-image';

    if (items.length === 0) {
      stripList.innerHTML =
        '<li class="book-strip-empty">No pages in queue. Close studio to add images or PDFs.</li>';
      return;
    }

    stripList.innerHTML = items
      .map((item, idx) => {
        const previewUrl = getPreviewUrl(item);
        const badgeText = isStitch
          ? `#${idx + 1}`
          : isFirstCover
            ? idx === 0
              ? 'Cover'
              : `p.${idx}`
            : `p.${idx + 1}`;
        const thumbHtml = previewUrl
          ? `<img src="${previewUrl}" alt="" style="transform: rotate(${item.rotation}deg);" />`
          : `<span class="mono">${escapeHtml(formatCode(item.detectedFormat))}</span>`;
        const rotBadge =
          item.rotation !== 0 ? `<span class="badge badge-rotate mono">${item.rotation}°</span>` : '';

        return `
          <li class="book-strip-item" data-item-id="${escapeHtml(item.id)}" data-item-idx="${idx}">
            <button type="button" class="book-strip-jump" data-strip-action="jump" title="Jump preview to ${escapeHtml(item.name)}">
              <span class="book-strip-thumb">${thumbHtml}</span>
              <span class="book-strip-info">
                <span class="book-strip-top">
                  <span class="badge mono${badgeText === 'Cover' ? ' badge-exif' : ''}">${badgeText}</span>
                  ${rotBadge}
                </span>
                <span class="book-strip-name">${escapeHtml(item.name)}</span>
              </span>
            </button>
            <div class="book-strip-actions">
              <button type="button" class="btn-icon" data-strip-action="move-up" ${idx === 0 ? 'disabled' : ''} title="Move up" aria-label="Move ${escapeHtml(item.name)} up">↑</button>
              <button type="button" class="btn-icon" data-strip-action="move-down" ${idx === items.length - 1 ? 'disabled' : ''} title="Move down" aria-label="Move ${escapeHtml(item.name)} down">↓</button>
              <button type="button" class="btn-icon" data-strip-action="rotate" title="Rotate 90°" aria-label="Rotate ${escapeHtml(item.name)} 90°">↻</button>
              <button type="button" class="btn-icon btn-icon-danger" data-strip-action="remove" title="Remove page" aria-label="Remove ${escapeHtml(item.name)}">×</button>
            </div>
          </li>
        `;
      })
      .join('');
  };

  // ---- Interactive Book Reader & Stitch Preview ----
  const createPageSheetElement = (
    page: PreviewPage | null,
    opts: BookOptions,
    totalItemCount: number,
  ): HTMLDivElement => {
    const sheet = document.createElement('div');
    sheet.className = 'book-page-sheet';

    const paperColor: BookPaperColor =
      opts.format === 'cbz' ? '#11141a' : opts.paperColor;
    const inkColor = getPaperInkColor(paperColor);
    const mutedInk = getPaperMutedInk(paperColor);
    const ruleColor = getPaperRuleColor(paperColor);

    sheet.style.backgroundColor = paperColor;
    sheet.style.color = inkColor;

    const aspect = getPageAspectRatio(opts, page ?? undefined);
    sheet.style.aspectRatio = String(aspect);

    if (!page) {
      sheet.classList.add('is-blank');
      const blankLabel = document.createElement('span');
      blankLabel.className = 'book-blank-note mono';
      blankLabel.style.color = mutedInk;
      blankLabel.textContent = 'End of book';
      sheet.appendChild(blankLabel);
      return sheet;
    }

    if (page.kind === 'title-page') {
      sheet.classList.add('is-title-page');
      const inner = document.createElement('div');
      inner.className = 'book-title-page-inner';
      inner.style.borderColor = ruleColor;

      const kicker = document.createElement('span');
      kicker.className = 'book-tp-kicker mono';
      kicker.style.color = mutedInk;
      kicker.textContent =
        opts.format === 'epub'
          ? 'EPUB 3.0 EDITION'
          : opts.format === 'cbz'
            ? 'COMIC ARCHIVE'
            : 'PHOTO BOOK';

      const ruleTop = document.createElement('div');
      ruleTop.className = 'book-tp-rule';
      ruleTop.style.backgroundColor = ruleColor;

      const h = document.createElement('h3');
      h.className = 'book-tp-title';
      h.textContent = opts.title.trim() || 'Untitled Book';

      inner.append(kicker, ruleTop, h);

      if (opts.author.trim()) {
        const authorEl = document.createElement('p');
        authorEl.className = 'book-tp-author';
        authorEl.style.color = mutedInk;
        authorEl.textContent = `By ${opts.author.trim()}`;
        inner.appendChild(authorEl);
      }

      const ruleBot = document.createElement('div');
      ruleBot.className = 'book-tp-rule';
      ruleBot.style.backgroundColor = ruleColor;

      const meta = document.createElement('span');
      meta.className = 'book-tp-meta mono';
      meta.style.color = mutedInk;
      meta.textContent = `${totalItemCount} ${totalItemCount === 1 ? 'Page' : 'Pages'}`;

      inner.append(ruleBot, meta);
      sheet.appendChild(inner);
      return sheet;
    }

    const item = page.item!;
    const useMargin =
      opts.format === 'pdf' && !(page.isCover && opts.coverMode === 'first-image');
    const padPx = useMargin ? getMarginPx(opts.margin) : 0;
    const showNum =
      opts.showPageNumbers &&
      !page.isCover &&
      (opts.format === 'pdf' || opts.format === 'epub') &&
      page.pageNumber !== null;

    sheet.style.padding = showNum
      ? `${padPx}px ${padPx}px ${Math.max(20, padPx + 14)}px`
      : `${padPx}px`;

    const media = document.createElement('div');
    media.className = 'book-page-media';

    const previewUrl = getPreviewUrl(item);
    if (previewUrl) {
      const img = document.createElement('img');
      img.className = 'book-page-img';
      img.src = previewUrl;
      img.alt = item.name;
      img.draggable = false;
      if (item.rotation === 90 || item.rotation === 270) {
        img.classList.add('is-quarter-rotated');
      }
      if (item.rotation !== 0) {
        img.style.transform = `rotate(${item.rotation}deg)`;
      }
      media.appendChild(img);
    } else {
      const fallback = document.createElement('div');
      fallback.className = 'book-page-fallback';
      fallback.style.color = mutedInk;
      fallback.innerHTML = `
        <span class="badge mono">${escapeHtml(formatCode(item.detectedFormat))}</span>
        <span class="book-fallback-name">${escapeHtml(item.name)}</span>
        <span class="book-fallback-sub">Decoded on export</span>
      `;
      media.appendChild(fallback);
    }

    sheet.appendChild(media);

    if (page.isCover) {
      const coverPill = document.createElement('span');
      coverPill.className = 'book-cover-pill mono';
      coverPill.textContent = 'COVER';
      sheet.appendChild(coverPill);
    }

    if (showNum) {
      const numEl = document.createElement('span');
      numEl.className = 'book-page-footer-num mono';
      numEl.style.color = mutedInk;
      numEl.textContent = String(page.pageNumber);
      sheet.appendChild(numEl);
    }

    return sheet;
  };

  const renderStitchPreview = (items: FileItem[]): void => {
    previewHeading.textContent = 'Stitched Layout Preview';
    previewSummary.textContent = describePreviewSummary(items, bookOptions);
    setVisible(readerNav, false);

    readerStage.replaceChildren();
    if (items.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'book-stage-empty';
      empty.textContent = 'No images queued.';
      readerStage.appendChild(empty);
      return;
    }

    const scrollWrap = document.createElement('div');
    scrollWrap.className = `book-stitch-scroll dir-${bookOptions.stitchDirection}`;

    const canvas = document.createElement('div');
    canvas.className = `book-stitch-canvas dir-${bookOptions.stitchDirection}${bookOptions.stitchMatchSize ? ' match-size' : ''}`;
    canvas.style.backgroundColor = bookOptions.stitchBackground;
    const scaledGap = Math.max(0, Math.round(bookOptions.stitchGap * 0.45));
    canvas.style.gap = `${scaledGap}px`;
    canvas.style.padding = `${Math.max(6, scaledGap)}px`;

    items.forEach((item, idx) => {
      const tile = document.createElement('div');
      tile.className = 'book-stitch-tile';
      const url = getPreviewUrl(item);
      if (url) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = item.name;
        img.draggable = false;
        if (item.rotation !== 0) {
          img.style.transform = `rotate(${item.rotation}deg)`;
        }
        tile.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'book-stitch-placeholder mono';
        ph.textContent = `#${idx + 1} ${formatCode(item.detectedFormat)}`;
        tile.appendChild(ph);
      }
      const tag = document.createElement('span');
      tag.className = 'book-stitch-tag mono';
      tag.textContent = `#${idx + 1}`;
      tile.appendChild(tag);
      canvas.appendChild(tile);
    });

    scrollWrap.appendChild(canvas);
    readerStage.appendChild(scrollWrap);
  };

  const renderReaderPreview = (): void => {
    const items = params.getItems();
    if (bookOptions.format === 'stitch') {
      renderStitchPreview(items);
      return;
    }

    previewHeading.textContent = 'Book Reader Preview';
    previewSummary.textContent = describePreviewSummary(items, bookOptions);
    setVisible(readerNav, true);

    const { sheets, contentTotal } = buildPreviewModel(items, bookOptions);
    if (sheets.length === 0) {
      readerStage.replaceChildren();
      const empty = document.createElement('p');
      empty.className = 'book-stage-empty';
      empty.textContent = 'No pages queued.';
      readerStage.appendChild(empty);
      pageIndicator.textContent = '0 / 0';
      pageScrubber.min = '0';
      pageScrubber.max = '0';
      pageScrubber.value = '0';
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      return;
    }

    currentSheetIdx = Math.max(0, Math.min(sheets.length - 1, currentSheetIdx));
    const sheet = sheets[currentSheetIdx];

    const spread = document.createElement('div');
    spread.className = `book-spread ${sheet.isSpread ? 'is-spread-2up' : 'is-single'}${
      bookOptions.direction === 'rtl' ? ' is-rtl' : ''
    }`;

    if (sheet.isSpread) {
      const firstPage = sheet.pages[0] ?? null;
      const secondPage = sheet.pages[1] ?? null;
      const orderedPair =
        bookOptions.direction === 'rtl'
          ? [secondPage, firstPage]
          : [firstPage, secondPage];

      const leftSheet = createPageSheetElement(orderedPair[0], bookOptions, items.length);
      leftSheet.classList.add('book-spread-left');
      const rightSheet = createPageSheetElement(orderedPair[1], bookOptions, items.length);
      rightSheet.classList.add('book-spread-right');

      spread.append(leftSheet, rightSheet);
    } else {
      const singleSheet = createPageSheetElement(sheet.pages[0] ?? null, bookOptions, items.length);
      spread.appendChild(singleSheet);
    }

    readerStage.replaceChildren(spread);

    // Update nav & scrubber
    pageIndicator.textContent = describeSheet(sheet, contentTotal);
    pageScrubber.min = '0';
    pageScrubber.max = String(Math.max(0, sheets.length - 1));
    pageScrubber.value = String(currentSheetIdx);
    pageScrubber.disabled = sheets.length <= 1;
    prevBtn.disabled = currentSheetIdx <= 0;
    nextBtn.disabled = currentSheetIdx >= sheets.length - 1;
  };

  const jumpToItemIndex = (itemIdx: number): void => {
    if (bookOptions.format === 'stitch') return;
    const { sheets } = buildPreviewModel(params.getItems(), bookOptions);
    const targetSheet = sheets.findIndex((s) =>
      s.pages.some((p) => p.kind === 'item' && p.itemIndex === itemIdx),
    );
    if (targetSheet >= 0) {
      currentSheetIdx = targetSheet;
      renderReaderPreview();
    }
  };

  const stepSheet = (delta: number): void => {
    if (bookOptions.format === 'stitch') return;
    const { sheets } = buildPreviewModel(params.getItems(), bookOptions);
    if (sheets.length === 0) return;
    const next = Math.max(0, Math.min(sheets.length - 1, currentSheetIdx + delta));
    if (next !== currentSheetIdx) {
      currentSheetIdx = next;
      renderReaderPreview();
    }
  };

  const refreshAll = (resetBuild = false): void => {
    if (resetBuild) invalidateBuild();
    syncControls();
    renderPageStrip();
    renderReaderPreview();
  };

  // ---- Build / Download / Share ----
  const runBuild = async (): Promise<BookBuildResult | null> => {
    const items = params.getItems();
    if (items.length === 0 || isBuilding) return null;

    isBuilding = true;
    syncControls();
    setVisible(buildProgressTrack, true);
    buildProgressFill.style.width = '4%';
    buildStatusEl.textContent = `Preparing ${items.length} ${items.length === 1 ? 'page' : 'pages'}…`;
    exportBtn.textContent = 'Building…';

    try {
      const snapshot = [...items];
      const optsCopy: BookOptions = { ...bookOptions };
      const convCopy: ConversionOptions = {
        ...params.conversionOptions,
        icoSizes: [...params.conversionOptions.icoSizes],
      };

      const result = await buildBook(
        snapshot,
        optsCopy,
        params.workerPool,
        convCopy,
        (completed, total, stage) => {
          if (closed) return;
          const pct = total > 0 ? Math.max(4, Math.min(100, Math.round((completed / total) * 100))) : 50;
          buildProgressFill.style.width = `${pct}%`;
          buildStatusEl.textContent = `${stage} (${completed}/${total})`;
        },
      );

      if (closed) return null;

      lastBuiltResult = result;
      buildProgressFill.style.width = '100%';
      const baseSummary = `Built ${result.fileName} (${formatBytes(result.blob.size)} · ${result.pageCount} ${result.pageCount === 1 ? 'page' : 'pages'})`;
      buildStatusEl.textContent = result.warning
        ? `${baseSummary} — ${result.warning}`
        : baseSummary;

      if (result.warning) {
        params.onToast(result.warning);
      }
      return result;
    } catch (err) {
      if (!closed) {
        const msg = err instanceof Error ? err.message : 'Book build failed.';
        buildStatusEl.textContent = `Error: ${msg}`;
        params.onToast(msg);
      }
      return null;
    } finally {
      isBuilding = false;
      if (!closed) {
        syncControls();
      }
    }
  };

  const handleExport = async (): Promise<void> => {
    const result = lastBuiltResult ?? (await runBuild());
    if (!result || closed) return;
    triggerDownload(result.blob, result.fileName);
    params.onHaptic?.([12, 35, 16]);
    params.onToast(`Downloaded ${result.fileName} (${formatBytes(result.blob.size)}).`);
  };

  const handleShare = async (): Promise<void> => {
    const result = lastBuiltResult ?? (await runBuild());
    if (!result || closed) return;
    params.onHaptic?.([12, 35, 16]);

    const file = new File([result.blob], result.fileName, {
      type: result.mime || result.blob.type || 'application/octet-stream',
    });

    if (!canShareFile(file)) {
      triggerDownload(result.blob, result.fileName);
      params.onToast('Direct share unsupported for this format — downloaded instead.');
      return;
    }

    try {
      await navigator.share({
        files: [file],
        title: bookOptions.title.trim() || result.fileName,
      });
    } catch (err) {
      if (isAbortError(err)) return;
      params.onToast(err instanceof Error ? err.message : 'Unable to share file.');
    }
  };

  // ---- Event Listeners ----

  // Format tabs
  card.querySelectorAll<HTMLButtonElement>('.book-format-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const next = tab.dataset.bookFormat as BookFormat | undefined;
      if (!next || next === bookOptions.format) return;
      bookOptions.format = next;
      if (next === 'stitch') {
        bookOptions.imageFormat = persistedStitchImageFormat;
      } else if (next === 'cbz') {
        bookOptions.imageFormat = persistedCbzImageFormat;
      }
      currentSheetIdx = 0;
      refreshAll(true);
    });
  });

  // Metadata
  titleInput.addEventListener('input', () => {
    bookOptions.title = titleInput.value;
    invalidateBuild();
    renderReaderPreview();
  });

  authorInput.addEventListener('input', () => {
    bookOptions.author = authorInput.value;
    invalidateBuild();
    renderReaderPreview();
  });

  // PDF & EPUB & CBZ controls
  pageSizeSelect.addEventListener('change', () => {
    bookOptions.pageSize = pageSizeSelect.value as PdfPageSize;
    refreshAll(true);
  });

  coverModeSelect.addEventListener('change', () => {
    bookOptions.coverMode = coverModeSelect.value as BookCoverMode;
    currentSheetIdx = 0;
    refreshAll(true);
  });

  layoutSingleBtn.addEventListener('click', () => {
    if (bookOptions.layout === 'single') return;
    bookOptions.layout = 'single' as BookLayout;
    currentSheetIdx = 0;
    refreshAll(true);
  });

  layoutSpreadBtn.addEventListener('click', () => {
    if (bookOptions.layout === 'spread-2up') return;
    bookOptions.layout = 'spread-2up' as BookLayout;
    currentSheetIdx = 0;
    refreshAll(true);
  });

  dirLtrBtn.addEventListener('click', () => {
    if (bookOptions.direction === 'ltr') return;
    bookOptions.direction = 'ltr' as BookDirection;
    refreshAll(true);
  });

  dirRtlBtn.addEventListener('click', () => {
    if (bookOptions.direction === 'rtl') return;
    bookOptions.direction = 'rtl' as BookDirection;
    refreshAll(true);
  });

  marginSelect.addEventListener('change', () => {
    bookOptions.margin = marginSelect.value as BookMarginPreset;
    refreshAll(true);
  });

  card.querySelectorAll<HTMLButtonElement>('.paper-swatch').forEach((swatch) => {
    swatch.addEventListener('click', () => {
      const next = swatch.dataset.paper as BookPaperColor | undefined;
      if (!next || next === bookOptions.paperColor) return;
      bookOptions.paperColor = next;
      refreshAll(true);
    });
  });

  pageNumbersInput.addEventListener('change', () => {
    bookOptions.showPageNumbers = pageNumbersInput.checked;
    refreshAll(true);
  });

  // Stitch controls
  stitchDirSelect.addEventListener('change', () => {
    bookOptions.stitchDirection = stitchDirSelect.value as StitchDirection;
    refreshAll(true);
  });

  stitchBgInput.addEventListener('input', () => {
    bookOptions.stitchBackground = stitchBgInput.value;
    stitchBgHex.textContent = bookOptions.stitchBackground.toUpperCase();
    invalidateBuild();
    renderReaderPreview();
  });

  stitchGapInput.addEventListener('input', () => {
    bookOptions.stitchGap = Number(stitchGapInput.value);
    stitchGapVal.textContent = `${bookOptions.stitchGap} px`;
    invalidateBuild();
    renderReaderPreview();
  });

  stitchMatchInput.addEventListener('change', () => {
    bookOptions.stitchMatchSize = stitchMatchInput.checked;
    refreshAll(true);
  });

  // Encoding controls
  imgFormatSelect.addEventListener('change', () => {
    const selectedFmt = imgFormatSelect.value as 'jpeg' | 'webp' | 'png';
    bookOptions.imageFormat = selectedFmt;
    if (bookOptions.format === 'stitch') {
      persistedStitchImageFormat = selectedFmt;
    } else if (bookOptions.format === 'cbz') {
      persistedCbzImageFormat = selectedFmt;
    }
    refreshAll(true);
  });

  maxEdgeSelect.addEventListener('change', () => {
    bookOptions.maxPageEdge = Number(maxEdgeSelect.value);
    refreshAll(true);
  });

  qualityInput.addEventListener('input', () => {
    bookOptions.quality = Number(qualityInput.value);
    qualityVal.textContent = `${bookOptions.quality}%`;
    invalidateBuild();
  });

  losslessInput.addEventListener('change', () => {
    bookOptions.lossless = losslessInput.checked;
    refreshAll(true);
  });

  // Page strip controls
  stripSortBtn.addEventListener('click', () => {
    params.onSortNatural();
    refreshAll(true);
  });

  stripReverseBtn.addEventListener('click', () => {
    params.onReverse();
    refreshAll(true);
  });

  stripList.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>(
      'button[data-strip-action]',
    );
    if (!btn) return;
    const li = btn.closest<HTMLLIElement>('li.book-strip-item');
    const id = li?.dataset.itemId;
    const idx = li ? Number(li.dataset.itemIdx) : -1;
    if (!id || idx < 0) return;

    const action = btn.dataset.stripAction;
    if (action === 'jump') {
      jumpToItemIndex(idx);
    } else if (action === 'move-up' && idx > 0) {
      params.onReorder(idx, idx - 1);
      refreshAll(true);
    } else if (action === 'move-down' && idx < params.getItems().length - 1) {
      params.onReorder(idx, idx + 1);
      refreshAll(true);
    } else if (action === 'rotate') {
      params.onRotate(id);
      refreshAll(true);
    } else if (action === 'remove') {
      const cachedUrl = previewObjectUrls.get(id);
      if (cachedUrl) {
        URL.revokeObjectURL(cachedUrl);
        previewObjectUrls.delete(id);
      }
      params.onRemove(id);
      if (params.getItems().length === 0) {
        close();
        return;
      }
      refreshAll(true);
    }
  });

  // Reader navigation
  prevBtn.addEventListener('click', () => stepSheet(-1));
  nextBtn.addEventListener('click', () => stepSheet(1));
  pageScrubber.addEventListener('input', () => {
    currentSheetIdx = Number(pageScrubber.value);
    renderReaderPreview();
  });

  // Touch swipe on preview stage
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeActive = false;

  readerStage.addEventListener('pointerdown', (ev) => {
    if (bookOptions.format === 'stitch') return;
    swipeStartX = ev.clientX;
    swipeStartY = ev.clientY;
    swipeActive = true;
  });

  readerStage.addEventListener('pointerup', (ev) => {
    if (!swipeActive || bookOptions.format === 'stitch') return;
    swipeActive = false;
    const dx = ev.clientX - swipeStartX;
    const dy = ev.clientY - swipeStartY;
    if (Math.abs(dx) >= 36 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      if (dx < 0) {
        stepSheet(1);
      } else {
        stepSheet(-1);
      }
    }
  });

  readerStage.addEventListener('pointercancel', () => {
    swipeActive = false;
  });

  // Footer export / share
  exportBtn.addEventListener('click', () => {
    void handleExport();
  });

  shareBtn.addEventListener('click', () => {
    void handleShare();
  });

  // Lifecycle & Keyboard
  const close = (): void => {
    if (closed) return;
    closed = true;
    window.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
    document.body.style.overflow = prevOverflow;
    for (const url of previewObjectUrls.values()) {
      URL.revokeObjectURL(url);
    }
    previewObjectUrls.clear();
    if (activeCloseBookModal === close) {
      activeCloseBookModal = null;
    }
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
      return;
    }
    const activeEl = document.activeElement;
    const isTyping =
      activeEl instanceof HTMLInputElement &&
      activeEl.type !== 'range' &&
      activeEl.type !== 'checkbox';
    if (isTyping || activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLSelectElement) {
      return;
    }
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      stepSheet(-1);
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      stepSheet(1);
    }
  };

  activeCloseBookModal = close;

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) {
      close();
    }
  });
  window.addEventListener('keydown', onKeyDown);

  // Initial render
  refreshAll(false);
  invalidateBuild();
  closeBtn.focus({ preventScroll: true });
}
