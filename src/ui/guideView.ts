import type { PoolTelemetry } from '../engine/workerPool';
import { FORMAT_SPECS, type OutputFormat } from '../types/converter';
import {
  copyTextToClipboard,
  detectInstallPlatform,
  getCleanAppUrl,
  getPlatformInstallCards,
} from './installModal';

export type GuideTab = 'overview' | 'formats' | 'install' | 'engine';

export interface GuideRuntimeState {
  isOnline: boolean;
  offlineReady: boolean;
  storageChecked: boolean;
  opfsReady: boolean;
  telemetry: PoolTelemetry;
  hardwareCores: number;
  canNativeInstall: boolean;
  isInstalledStandalone: boolean;
  generatingSample: 'studio' | 'big-6k' | null;
}

export interface GuideViewCallbacks {
  onBack: () => void;
  onSelectTab: (tab: GuideTab) => void;
  onGenerateSample: (preset: 'studio' | 'big-6k') => void;
  onTriggerInstall: () => void;
  onCopyLink: () => void;
}

export interface GuideViewController {
  setActiveTab: (tab: GuideTab) => void;
  syncRuntime: (state: GuideRuntimeState) => void;
  focusBackOrHeading: () => void;
}

const GUIDE_TABS: { id: GuideTab; label: string }[] = [
  { id: 'overview', label: 'How It Works' },
  { id: 'formats', label: 'Formats & Books' },
  { id: 'install', label: 'Install' },
  { id: 'engine', label: 'Engine & Tests' },
];

const FORMAT_MATRIX_ORDER: (OutputFormat | 'heic')[] = [
  'webp',
  'avif',
  'jpeg',
  'png',
  'jxl',
  'heic',
  'tiff',
  'gif',
  'bmp',
  'ico',
  'svg',
  'pdf',
];

const FORMAT_EXTENSIONS: Record<OutputFormat | 'heic', string> = {
  webp: '.webp',
  avif: '.avif',
  jpeg: '.jpg, .jpeg, .jfif',
  png: '.png',
  jxl: '.jxl',
  heic: '.heic, .heif, .hif',
  tiff: '.tif, .tiff',
  gif: '.gif',
  bmp: '.bmp, .dib',
  ico: '.ico',
  svg: '.svg',
  pdf: '.pdf',
};

const FORMAT_EXTRA_NOTES: Partial<Record<OutputFormat, string>> = {
  webp: 'Native WebP or libwebp WASM (lossless, high effort, Safari)',
  avif: 'libavif WASM with automatic tiling for ≥ 2048 px images',
  jpeg: 'Progressive MozJPEG WASM; optional EXIF keep on JPG → JPG',
  png: 'Lossless with alpha; optional OxiPNG L1–L3 recompression',
  jxl: 'Next-gen lossless & high fidelity via libjxl WASM',
  tiff: 'Uncompressed RGBA raster via UTIF2 for print & archival',
  gif: '256-color quantized palette with 1-bit transparency via gifenc',
  bmp: 'Raw 24-bit Windows bitmap composited over matte color',
  ico: 'Extracts best frame (in); multi-size 16–256 px PNG-in-ICO (out)',
  svg: 'DOM rasterizer up to 8192 px (in); embedded PNG viewBox (out)',
  pdf: 'Bidirectional: multi-page rasterizer (150–300 DPI) & PDF 1.4 writer',
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildFormatMatrixRowsHtml(): string {
  return FORMAT_MATRIX_ORDER.map((key) => {
    if (key === 'heic') {
      return `
        <tr>
          <td><strong>HEIC / HEIF</strong></td>
          <td class="mono">${FORMAT_EXTENSIONS.heic}</td>
          <td><span class="guide-pill guide-pill-yes">Yes</span></td>
          <td><span class="guide-pill guide-pill-no">Input only</span></td>
          <td>libheif-js WASM</td>
          <td>Decode</td>
          <td>Apple / iPhone photo decode to any of the 11 output formats</td>
        </tr>
      `;
    }

    const spec = FORMAT_SPECS[key];
    const caps: string[] = [];
    if (spec.supportsAlpha) caps.push('Alpha');
    else caps.push('Matte');
    if (spec.supportsLossless) caps.push('Lossless');
    if (spec.supportsQuality) caps.push('Quality');

    const note = FORMAT_EXTRA_NOTES[key] ?? spec.hint;

    return `
      <tr>
        <td><strong>${escapeHtml(spec.label)}</strong></td>
        <td class="mono">${FORMAT_EXTENSIONS[key]}</td>
        <td><span class="guide-pill guide-pill-yes">Yes</span></td>
        <td><span class="guide-pill guide-pill-yes">Yes</span></td>
        <td>${escapeHtml(spec.engineLabel)}</td>
        <td>${caps.join(' · ')}</td>
        <td>${escapeHtml(note)}</td>
      </tr>
    `;
  }).join('');
}

function buildInstallCardsHtml(): string {
  const detectedPlatform = detectInstallPlatform();
  const cards = getPlatformInstallCards();

  return cards
    .map((card) => {
      const isCurrent = card.id === detectedPlatform;
      return `
        <article class="guide-card${isCurrent ? ' is-current-device' : ''}" data-platform="${card.id}">
          <div class="guide-card-head">
            <span class="badge mono">${escapeHtml(card.badge)}</span>
            ${isCurrent ? '<span class="guide-device-badge">This Device</span>' : ''}
          </div>
          <h3>${escapeHtml(card.title)}</h3>
          <p>${escapeHtml(card.subtitle)}</p>
          <ol class="guide-steps">
            ${card.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}
          </ol>
          ${card.note ? `<p class="guide-card-note">${escapeHtml(card.note)}</p>` : ''}
        </article>
      `;
    })
    .join('');
}

export function mountGuideView(
  container: HTMLElement,
  callbacks: GuideViewCallbacks,
): GuideViewController {
  const cleanUrl = getCleanAppUrl();

  container.innerHTML = `
    <div class="guide-hero">
      <div class="guide-hero-left">
        <button type="button" id="guide-back-btn" class="btn btn-sm guide-back-btn">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M19 12H5" />
            <path d="m12 19-7-7 7-7" />
          </svg>
          <span>Back to Converter</span>
        </button>
        <div>
          <h2 class="guide-hero-title" id="guide-heading" tabindex="-1">How PixelForge Works</h2>
          <p class="guide-hero-sub">100% local image, PDF &amp; book studio — zero uploads, offline-ready.</p>
        </div>
      </div>
    </div>

    <div class="guide-tabs" role="tablist" aria-label="Guide sections">
      ${GUIDE_TABS.map(
        (tab, idx) => `
          <button
            type="button"
            role="tab"
            id="guide-tab-${tab.id}"
            class="guide-tab${idx === 0 ? ' active' : ''}"
            data-guide-tab="${tab.id}"
            aria-selected="${idx === 0 ? 'true' : 'false'}"
            aria-controls="guide-panel-${tab.id}"
            tabindex="${idx === 0 ? '0' : '-1'}"
          >
            ${tab.label}
          </button>
        `,
      ).join('')}
    </div>

    <div
      class="guide-panel"
      id="guide-panel-overview"
      role="tabpanel"
      aria-labelledby="guide-tab-overview"
    >
      <div class="guide-grid-2">
        <article class="guide-card">
          <span class="badge mono">Privacy First</span>
          <h3>100% Local Privacy &amp; EXIF Control</h3>
          <p>
            Every decode, resize, matte fill, EXIF strip, PDF render, book build, and ZIP archive runs strictly inside your browser — zero servers and zero network uploads.
          </p>
          <ul class="guide-list">
            <li>Reads at most <strong>64 KB</strong> of file headers to detect format &amp; dimensions and <strong>128 KB</strong> for EXIF/GPS inspection before decoding.</li>
            <li><strong>Strip EXIF</strong> is enabled by default, removing GPS coordinates, camera make/model, software tags, PNG text/eXIf chunks, and WebP EXIF/XMP blocks.</li>
            <li>Optional metadata preservation works for unrotated <strong>JPEG → JPEG</strong> conversions and resets EXIF orientation to upright automatically.</li>
          </ul>
        </article>

        <article class="guide-card">
          <span class="badge mono">Multi-Core WASM</span>
          <h3>Single-Threaded WASM Worker Pool</h3>
          <p>
            Runs independent single-threaded WebAssembly codecs (<span class="mono">libwebp</span>, <span class="mono">libavif</span>, <span class="mono">MozJPEG</span>, <span class="mono">libjxl</span>, <span class="mono">OxiPNG</span>, <span class="mono">libheif-js</span>) alongside pure JS/TS engines across <strong>1–8 ES module Web Workers</strong>.
          </p>
          <ul class="guide-list">
            <li>Requires <strong>zero SharedArrayBuffer</strong> and <strong>zero COOP/COEP headers</strong> — deploys directly to static hosting like GitHub Pages.</li>
            <li>Moves image buffers via zero-copy Transferable <span class="mono">ArrayBuffer</span>s and immediately frees <span class="mono">ImageBitmap</span> and <span class="mono">OffscreenCanvas</span> memory after each stage.</li>
          </ul>
        </article>

        <article class="guide-card">
          <span class="badge mono">20–100+ MP Safe</span>
          <h3>Big-File Memory Protection</h3>
          <p>
            Estimates uncompressed working pixel RAM per job (<strong>~3× raw RGBA + source bytes</strong>) and automatically throttles parallel workers whenever active memory would exceed your chosen budget (512 MB, 1 GB, or 2 GB).
          </p>
          <ul class="guide-list">
            <li>Always keeps at least <strong>1 active worker</strong> so massive 50 MP+ files still complete without deadlocking.</li>
            <li>Enforces safe canvas dimension ceilings (<strong>16,384 px</strong> for conversion &amp; stitching, <strong>8,192 px</strong> for PDF/SVG rasterization) and automatically enables low-memory WebP and L1 OxiPNG modes above 12 MP.</li>
          </ul>
        </article>

        <article class="guide-card">
          <span class="badge mono">Off-Heap Staging</span>
          <h3>OPFS Staging &amp; Streaming ZIP</h3>
          <p>
            Probes the browser’s <strong>Origin Private File System (OPFS)</strong> on startup and stages converted outputs off the JavaScript heap, falling back seamlessly to Memory Staging in restricted/private sessions.
          </p>
          <ul class="guide-list">
            <li>Batch ZIP export streams completed files in non-blocking <strong>2 MB slices</strong> via <span class="mono">fflate</span>.</li>
            <li>Already-compressed formats (JPG, PNG, WebP, AVIF, JXL, GIF, ICO, PDF) use store-only <span class="mono">ZipPassThrough</span>; BMP, TIFF, and SVG use Deflate compression.</li>
          </ul>
        </article>

        <article class="guide-card">
          <span class="badge mono">WebGL2 + Worker CV</span>
          <h3>CamScanner Studio Workspace</h3>
          <p>
            Dedicated <strong>Scanner</strong> workspace (<span class="mono">#scanner</span>) combines a Web Worker Canny/chroma edge detector with a 4-pass WebGL2 shader pipeline (plus automatic CPU worker fallback).
          </p>
          <ul class="guide-list">
            <li>Live Camera border tracking with toggleable <strong>0.8s Auto-Shutter</strong>, Batch capture, 4 corner + 4 midpoint handles, <strong>magnetic edge snap</strong>, and an <strong>auto-dodging 2.5× loupe</strong>.</li>
            <li><strong>Zhang &amp; He</strong> aspect-ratio rectification, <strong>6 scan filters</strong> (default <em>Magic Color</em>), <strong>Hold to Compare</strong>, and persistent multi-page <strong>OPFS</strong> decks with direct PDF/ZIP/Share export.</li>
          </ul>
        </article>
      </div>

      <article class="guide-card">
        <span class="badge mono">Offline PWA</span>
        <h3>Offline-First Progressive Web App</h3>
        <p>
          Built with Workbox auto-update service worker precaching for the app shell and <span class="mono">CacheFirst</span> runtime caching for <span class="mono">.wasm</span> codec binaries (up to 90 days). Once loaded, PixelForge keeps converting images, PDFs, and books even with airplane mode enabled.
        </p>
      </article>
    </div>

    <div
      class="guide-panel"
      id="guide-panel-formats"
      role="tabpanel"
      aria-labelledby="guide-tab-formats"
      hidden
    >
      <article class="guide-card">
        <div class="guide-card-head">
          <h3>Complete Format Matrix (12 Inputs · 11 Outputs)</h3>
          <span class="badge mono">HEIC Input-Only · PDF Bidirectional</span>
        </div>
        <p>
          PixelForge inspects magic-byte headers rather than trusting file extensions, decoding 12 input formats locally and encoding to 11 output formats.
        </p>
        <div class="guide-table-wrap">
          <table class="guide-table">
            <thead>
              <tr>
                <th>Format</th>
                <th>Extensions</th>
                <th>Input</th>
                <th>Output</th>
                <th>Engine</th>
                <th>Capabilities</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              ${buildFormatMatrixRowsHtml()}
            </tbody>
          </table>
        </div>
      </article>

      <article class="guide-card">
        <span class="badge mono">Bidirectional PDF</span>
        <h3>PDF → Images &amp; Images → PDF</h3>
        <div class="guide-grid-2">
          <div class="guide-subcard">
            <h4>PDF → Images (<span class="mono">pdfjs-dist</span>)</h4>
            <p>
              Dropping a multi-page PDF automatically expands each page into its own queue item. Rasterize at <strong>150 DPI</strong> (Standard), <strong>200 DPI</strong> (Sharp Document), or <strong>300 DPI</strong> (Print, clamped ≤ 8,192 px) over your chosen matte color using a bundled local worker.
            </p>
          </div>
          <div class="guide-subcard">
            <h4>Images → PDF (Pure TS PDF 1.4)</h4>
            <p>
              Write single-page PDFs directly with <strong>Fit to Image</strong> (exact, no margins), <strong>A4</strong>, <strong>A5</strong>, or <strong>US Letter</strong> (auto Portrait/Landscape) using compact JPEG (<span class="mono">/DCTDecode</span>) or lossless RGB (<span class="mono">/FlateDecode</span>).
            </p>
          </div>
        </div>
      </article>

      <article class="guide-card">
        <div class="guide-card-head">
          <h3>Book &amp; Merge Studio + Interactive Reader Preview</h3>
          <span class="badge mono">4 Multi-Page Outputs</span>
        </div>
        <p>
          Compile any ordered queue (including unconverted HEIC, TIFF, JXL, SVG, or PDF pages) one page at a time to keep RAM low. Syncs live with drag-and-drop reorder, <strong>Sort 1→9</strong>, <strong>Reverse</strong>, and per-page <strong>90° rotation</strong>, and includes an interactive Single / 2-Up Reader Preview with keyboard arrows, touch swipe, scrubber, and mobile Web Share API Level 2.
        </p>
        <div class="guide-grid-2">
          <div class="guide-subcard">
            <h4>PDF Book (<span class="mono">.pdf</span>)</h4>
            <p>
              A4, A5, US Letter, or Fit to Image; Single Page or 2-Up Spread; LTR or RTL reading order; First-Photo, Generated Title Page, or No Cover; 4 margin presets; White, Warm Cream, or Obsidian paper tints; centered vector page numbers; and optional Lossless RGB.
            </p>
          </div>
          <div class="guide-subcard">
            <h4>EPUB 3.0 E-Book (<span class="mono">.epub</span>)</h4>
            <p>
              Spec-compliant fixed-layout (<span class="mono">pre-paginated</span>) archive with uncompressed <span class="mono">mimetype</span>, <span class="mono">content.opf</span>, <span class="mono">nav.xhtml</span>, legacy <span class="mono">toc.ncx</span>, and zero-recompression stored pages for Apple Books, Kindle, Kobo, and Google Play Books.
            </p>
          </div>
          <div class="guide-subcard">
            <h4>CBZ Comic Archive (<span class="mono">.cbz</span>)</h4>
            <p>
              Universal comic &amp; manga reader archive storing sequential JPEG, WebP, or PNG pages via store-only <span class="mono">ZipPassThrough</span> alongside <span class="mono">ComicInfo.xml</span> metadata (title, author, page dimensions, LTR/RTL Manga flag).
            </p>
          </div>
          <div class="guide-subcard">
            <h4>Stitched Long Image (<span class="mono">.webp / .jpg / .png</span>)</h4>
            <p>
              Combine pages into a Vertical Strip, Horizontal Strip, 2-Column Grid, or 3-Column Grid with optional dimension matching, 0–48 px spacing gap, custom background fill, and automatic 16,384 px / 80 MP canvas safety clamping.
            </p>
          </div>
        </div>
      </article>
    </div>

    <div
      class="guide-panel"
      id="guide-panel-install"
      role="tabpanel"
      aria-labelledby="guide-tab-install"
      hidden
    >
      <article class="guide-card">
        <div class="guide-card-head">
          <h3>Install PixelForge for Offline Use</h3>
          <span class="guide-pill guide-pill-yes" id="guide-installed-badge" style="display: none;">
            Installed (Standalone)
          </span>
        </div>
        <p>
          Add PixelForge to your home screen or desktop dock to launch full-screen with cached offline codecs.
        </p>
        <div class="guide-install-toolbar">
          <div class="guide-copy-bar">
            <span class="guide-copy-url mono" id="guide-install-url">${escapeHtml(cleanUrl)}</span>
            <button type="button" id="guide-copy-link-btn" class="btn btn-sm">
              Copy Link
            </button>
          </div>
          <button
            type="button"
            id="guide-native-install-btn"
            class="btn btn-mint btn-sm"
            style="display: none;"
          >
            Install PixelForge Now
          </button>
        </div>
      </article>

      <div class="guide-grid-2">
        ${buildInstallCardsHtml()}
      </div>
    </div>

    <div
      class="guide-panel"
      id="guide-panel-engine"
      role="tabpanel"
      aria-labelledby="guide-tab-engine"
      hidden
    >
      <article class="guide-card">
        <div class="guide-card-head">
          <h3>Live Runtime Diagnostics</h3>
          <span class="badge mono" id="guide-cores-badge">Local Browser Engine</span>
        </div>
        <div class="guide-runtime-grid" aria-label="Live runtime status">
          <div class="guide-runtime-card" id="runtime-online-chip">
            <span class="guide-runtime-label">Connection &amp; Cache</span>
            <span class="guide-runtime-value">
              <span class="status-dot" id="runtime-status-dot"></span>
              <strong id="runtime-status-text">Online</strong>
            </span>
          </div>

          <div class="guide-runtime-card" id="runtime-workers-chip">
            <span class="guide-runtime-label">Parallel Workers</span>
            <span class="guide-runtime-value mono">
              <strong id="runtime-workers-val">0 cores</strong>
            </span>
          </div>

          <div class="guide-runtime-card" id="runtime-storage-chip">
            <span class="guide-runtime-label">Output Staging</span>
            <span class="guide-runtime-value">
              <strong id="runtime-storage-val">Checking storage…</strong>
            </span>
          </div>

          <div class="guide-runtime-card">
            <span class="guide-runtime-label">Privacy Mode</span>
            <span class="guide-runtime-value">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3" y="11" width="18" height="11" rx="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
              <strong>Zero uploads · 100% local</strong>
            </span>
          </div>
        </div>

        <div class="inspector-memory-box guide-ram-box">
          <div class="control-label-row">
            <span id="guide-ram-label">RAM Budget</span>
            <span class="mono control-value" id="guide-ram-value">0 / 1024 MB</span>
          </div>
          <div class="memory-track" aria-hidden="true">
            <div class="memory-fill" id="guide-ram-fill" style="width: 0%;"></div>
          </div>
        </div>
      </article>

      <article class="guide-card">
        <div class="guide-card-head">
          <h3>Local Sample Generators &amp; Stress Tests</h3>
          <span class="badge mono">Canvas 2D Procedural PNG</span>
        </div>
        <p>
          Generate a calibration photo or a high-entropy 22.1 MP stress image locally to test codecs, compression ratios, and big-file memory throttling. Selecting a sample adds it to your queue and returns straight to the Converter.
        </p>
        <div class="guide-sample-actions">
          <button type="button" id="sample-hd-btn" class="btn btn-primary">
            Try HD Studio Sample
          </button>
          <button type="button" id="sample-6k-btn" class="btn btn-coral">
            6K Big-File Test (22 MP)
          </button>
        </div>
        <div class="guide-sample-specs mono">
          <span>HD Studio: 1920 × 1280 (2.5 MP) calibration pattern</span>
          <span>6K Stress: 5760 × 3840 (22.1 MP) deterministic film-grain PNG</span>
        </div>
      </article>
    </div>
  `;

  const backBtn = container.querySelector<HTMLButtonElement>('#guide-back-btn');
  const headingEl = container.querySelector<HTMLElement>('#guide-heading');
  const tabList = container.querySelector<HTMLElement>('.guide-tabs');
  const tabButtons = Array.from(
    container.querySelectorAll<HTMLButtonElement>('.guide-tab[data-guide-tab]'),
  );
  const panels: Record<GuideTab, HTMLElement | null> = {
    overview: container.querySelector<HTMLElement>('#guide-panel-overview'),
    formats: container.querySelector<HTMLElement>('#guide-panel-formats'),
    install: container.querySelector<HTMLElement>('#guide-panel-install'),
    engine: container.querySelector<HTMLElement>('#guide-panel-engine'),
  };

  backBtn?.addEventListener('click', () => {
    callbacks.onBack();
  });

  tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.guideTab as GuideTab | undefined;
      if (tab) callbacks.onSelectTab(tab);
    });
  });

  tabList?.addEventListener('keydown', (e) => {
    const key = e.key;
    if (key !== 'ArrowRight' && key !== 'ArrowLeft' && key !== 'Home' && key !== 'End') {
      return;
    }
    const currentIdx = tabButtons.findIndex((b) => b === document.activeElement);
    if (currentIdx === -1) return;
    e.preventDefault();

    let nextIdx = currentIdx;
    if (key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabButtons.length;
    else if (key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabButtons.length) % tabButtons.length;
    else if (key === 'Home') nextIdx = 0;
    else if (key === 'End') nextIdx = tabButtons.length - 1;

    const targetBtn = tabButtons[nextIdx];
    const targetTab = targetBtn?.dataset.guideTab as GuideTab | undefined;
    if (targetBtn && targetTab) {
      targetBtn.focus();
      callbacks.onSelectTab(targetTab);
    }
  });

  const copyBtn = container.querySelector<HTMLButtonElement>('#guide-copy-link-btn');
  copyBtn?.addEventListener('click', async () => {
    const urlToCopy = getCleanAppUrl();
    const ok = await copyTextToClipboard(urlToCopy);
    if (ok) {
      copyBtn.textContent = 'Copied!';
      callbacks.onCopyLink();
      window.setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = 'Copy Link';
      }, 2000);
    }
  });

  container.querySelector<HTMLButtonElement>('#guide-native-install-btn')?.addEventListener('click', () => {
    callbacks.onTriggerInstall();
  });

  container.querySelector<HTMLButtonElement>('#sample-hd-btn')?.addEventListener('click', () => {
    callbacks.onGenerateSample('studio');
  });

  container.querySelector<HTMLButtonElement>('#sample-6k-btn')?.addEventListener('click', () => {
    callbacks.onGenerateSample('big-6k');
  });

  const setActiveTab = (tab: GuideTab): void => {
    tabButtons.forEach((btn) => {
      const isSelected = btn.dataset.guideTab === tab;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
      btn.tabIndex = isSelected ? 0 : -1;
    });

    for (const key of Object.keys(panels) as GuideTab[]) {
      const panel = panels[key];
      if (panel) panel.hidden = key !== tab;
    }
  };

  const syncRuntime = (state: GuideRuntimeState): void => {
    const dot = container.querySelector<HTMLElement>('#runtime-status-dot');
    const statusText = container.querySelector<HTMLElement>('#runtime-status-text');
    const workersVal = container.querySelector<HTMLElement>('#runtime-workers-val');
    const storageVal = container.querySelector<HTMLElement>('#runtime-storage-val');
    const coresBadge = container.querySelector<HTMLElement>('#guide-cores-badge');
    const ramLabel = container.querySelector<HTMLElement>('#guide-ram-label');
    const ramVal = container.querySelector<HTMLElement>('#guide-ram-value');
    const ramFill = container.querySelector<HTMLElement>('#guide-ram-fill');
    const installBtn = container.querySelector<HTMLButtonElement>('#guide-native-install-btn');
    const installedBadge = container.querySelector<HTMLElement>('#guide-installed-badge');
    const sampleHdBtn = container.querySelector<HTMLButtonElement>('#sample-hd-btn');
    const sample6kBtn = container.querySelector<HTMLButtonElement>('#sample-6k-btn');

    if (dot && statusText) {
      if (!state.isOnline) {
        dot.classList.add('offline');
        statusText.textContent = state.offlineReady ? 'Offline · Ready' : 'Offline';
      } else {
        dot.classList.remove('offline');
        statusText.textContent = state.offlineReady ? 'Offline-Ready' : 'Online';
      }
    }

    if (workersVal) {
      workersVal.textContent =
        state.telemetry.activeWorkers > 0
          ? `${state.telemetry.activeWorkers}/${state.telemetry.maxWorkers} active`
          : `${state.telemetry.maxWorkers} / ${state.hardwareCores} ${state.hardwareCores === 1 ? 'core' : 'cores'}`;
    }

    if (coresBadge) {
      coresBadge.textContent = `${state.hardwareCores} ${state.hardwareCores === 1 ? 'CPU core' : 'CPU cores'} detected`;
    }

    if (storageVal) {
      storageVal.textContent = !state.storageChecked
        ? 'Checking storage…'
        : state.opfsReady
          ? 'OPFS Staging'
          : 'Memory Staging';
    }

    if (ramLabel && ramVal && ramFill) {
      const pct = Math.min(
        100,
        Math.round((state.telemetry.activeMemoryMB / state.telemetry.budgetMemoryMB) * 100),
      );
      ramLabel.textContent = state.telemetry.throttledForMemory
        ? `RAM Throttled · ${state.telemetry.activeWorkers}/${state.telemetry.maxWorkers} W`
        : `RAM Budget · ${state.telemetry.activeWorkers}/${state.telemetry.maxWorkers} W`;
      ramVal.textContent = `${state.telemetry.activeMemoryMB} / ${state.telemetry.budgetMemoryMB} MB`;
      ramFill.style.width = `${pct}%`;
      ramFill.classList.toggle('throttled', state.telemetry.throttledForMemory || pct >= 85);
    }

    if (installBtn) {
      installBtn.style.display =
        state.canNativeInstall && !state.isInstalledStandalone ? '' : 'none';
    }

    if (installedBadge) {
      installedBadge.style.display = state.isInstalledStandalone ? '' : 'none';
    }

    if (sampleHdBtn) {
      sampleHdBtn.disabled = state.generatingSample !== null;
      sampleHdBtn.textContent =
        state.generatingSample === 'studio' ? 'Generating HD…' : 'Try HD Studio Sample';
    }

    if (sample6kBtn) {
      sample6kBtn.disabled = state.generatingSample !== null;
      sample6kBtn.textContent =
        state.generatingSample === 'big-6k'
          ? 'Generating 6K (22 MP)…'
          : '6K Big-File Test (22 MP)';
    }
  };

  const focusBackOrHeading = (): void => {
    if (backBtn) backBtn.focus();
    else headingEl?.focus();
  };

  return {
    setActiveTab,
    syncRuntime,
    focusBackOrHeading,
  };
}
