import { Zip, ZipPassThrough } from 'fflate';
import {
  exportScannedCanvasToBlob,
  exportScannedCanvasToFile,
  loadScannerBlobCanvas,
  loadScannerSourceCanvas,
  renderCanvasThumbnailBlob,
  rotateCanvas90,
} from '../engine/documentScanner';
import { inspectImageHeader } from '../engine/formatDetect';
import { encodeMultiPagePdf, rgbaToRgbBytes, type PdfImagePage } from '../engine/pdfCodec';
import { inspectPdfFile, rasterizePdfPage } from '../engine/pdfRasterizer';
import { generateDocumentScanSample } from '../engine/sampleGenerator';
import { scannerWorkerClient } from '../engine/scannerClient';
import { scannerGpuRenderer } from '../engine/scannerGpu';
import {
  DEFAULT_INSET_QUAD,
  DEFAULT_SCAN_SETTINGS,
  FULL_FRAME_QUAD,
  SCAN_FILTER_META,
  SCAN_FILTER_ORDER,
  SCAN_QUALITY_JPEG,
  SCAN_QUALITY_MAX_EDGE,
  cloneQuad,
  cloneSettings,
  computeRectifiedDimensions,
  isValidQuad,
  moveAndSnapEdgeMidpoint,
  rotateQuad90CW,
  snapCornerToEdges,
  type ScanAspectPreset,
  type ScanEdgeSegment,
  type ScanEnhanceSettings,
  type ScanExportQuality,
  type ScanFilterMode,
  type ScanPoint,
  type ScanQuad,
} from '../engine/scannerMath';
import {
  createEmptyManifest,
  scannerStorage,
  type ScannerPageRecord,
  type ScannerSessionManifest,
} from '../engine/scannerStorage';
import type { ConversionWorkerPool } from '../engine/workerPool';
import type {
  ConversionOptions,
  FileItem,
  InputFormat,
  RotationDegrees,
} from '../types/converter';

export interface ScannerFocusResult {
  file: File;
  width: number;
  height: number;
  filter: ScanFilterMode;
}

export interface ScannerViewCallbacks {
  onBackToConverter: () => void;
  onSendToQueue: (files: File[]) => Promise<void>;
  onOpenInBookStudio: (files: File[]) => Promise<void>;
  onToast: (msg: string) => void;
  onHaptic: (pattern?: number | number[]) => void;
  workerPool: ConversionWorkerPool;
  getConversionOptions: () => ConversionOptions;
  supportsFileShare: boolean;
}

export interface ScannerViewController {
  onShow: () => void;
  onHide: () => void;
  importFilesToSession: (files: File[]) => Promise<void>;
  openQueueItemFocus: (
    item: FileItem,
    onSaveBack: (result: ScannerFocusResult) => void,
  ) => Promise<void>;
}

type ScannerStepMode = 'crop' | 'enhance';
type CameraCaptureMode = 'single' | 'batch';

interface ActiveFocusState {
  item: FileItem;
  onSaveBack: (result: ScannerFocusResult) => void;
  sourceCanvas: HTMLCanvasElement;
  sourceRev: number;
  quad: ScanQuad;
  edges: ScanEdgeSegment[];
  confidence: number;
  settings: ScanEnhanceSettings;
}

const PREVIEW_MAX_EDGE = 1200;
const EXPORT_MAX_EDGE_FOCUS = 3200;
const AUTO_SHUTTER_HOLD_MS = 800;
const AUTO_SHUTTER_COOLDOWN_MS = 1500;
const CORNER_LABELS = [
  'Top-left corner',
  'Top-right corner',
  'Bottom-right corner',
  'Bottom-left corner',
];
const EDGE_LABELS = ['Top edge', 'Right edge', 'Bottom edge', 'Left edge'];
const ASPECT_OPTIONS: { id: ScanAspectPreset; label: string }[] = [
  { id: 'auto', label: 'Auto (3D)' },
  { id: 'a4', label: 'A4' },
  { id: 'letter', label: 'US Letter' },
  { id: 'id-card', label: 'ID Card' },
];
const QUALITY_OPTIONS: { id: ScanExportQuality; label: string; hint: string }[] = [
  { id: 'compact', label: 'Compact', hint: '1600px' },
  { id: 'print', label: 'Print', hint: '2400px' },
  { id: 'max', label: 'Max', hint: '3200px' },
];

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generatePageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `scan-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function sanitizeFileStem(name: string): string {
  const cleaned = name.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\s+/g, '-');
  return cleaned || `Scanned-Document-${new Date().toISOString().slice(0, 10)}`;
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
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function releaseCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function maxCornerDelta(a: ScanQuad, b: ScanQuad): number {
  let maxD = 0;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
    if (d > maxD) maxD = d;
  }
  return maxD;
}

function smoothQuad(prev: ScanQuad, next: ScanQuad, alpha: number): ScanQuad {
  const lerp = (u: number, v: number): number => u + (v - u) * alpha;
  return [
    { x: lerp(prev[0].x, next[0].x), y: lerp(prev[0].y, next[0].y) },
    { x: lerp(prev[1].x, next[1].x), y: lerp(prev[1].y, next[1].y) },
    { x: lerp(prev[2].x, next[2].x), y: lerp(prev[2].y, next[2].y) },
    { x: lerp(prev[3].x, next[3].x), y: lerp(prev[3].y, next[3].y) },
  ];
}

function formatSigned(val: number): string {
  return val > 0 ? `+${val}` : String(val);
}

function aspectLabel(preset: ScanAspectPreset): string {
  return ASPECT_OPTIONS.find((a) => a.id === preset)?.label ?? preset.toUpperCase();
}

function svgPoints(quad: ScanQuad): string {
  return quad
    .map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`)
    .join(' ');
}

function svgCornerBrackets(quad: ScanQuad): string {
  const parts: string[] = [];
  for (let i = 0; i < 4; i++) {
    const c = quad[i];
    const prev = quad[(i + 3) % 4];
    const next = quad[(i + 1) % 4];
    const toPrevX = prev.x - c.x;
    const toPrevY = prev.y - c.y;
    const lenP = Math.hypot(toPrevX, toPrevY) || 1;
    const toNextX = next.x - c.x;
    const toNextY = next.y - c.y;
    const lenN = Math.hypot(toNextX, toNextY) || 1;
    const arm = Math.min(0.065, lenP * 0.25, lenN * 0.25);
    const p1x = (c.x + (toPrevX / lenP) * arm) * 1000;
    const p1y = (c.y + (toPrevY / lenP) * arm) * 1000;
    const p2x = (c.x + (toNextX / lenN) * arm) * 1000;
    const p2y = (c.y + (toNextY / lenN) * arm) * 1000;
    parts.push(
      `M${p1x.toFixed(1)},${p1y.toFixed(1)} L${(c.x * 1000).toFixed(1)},${(c.y * 1000).toFixed(1)} L${p2x.toFixed(1)},${p2y.toFixed(1)}`,
    );
  }
  return parts.join(' ');
}

async function createZipFromEntries(
  entries: { name: string; bytes: Uint8Array }[],
): Promise<Blob> {
  const chunks: Uint8Array[] = [];
  let resolveDone!: () => void;
  let rejectDone!: (err: Error) => void;
  const donePromise = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const zip = new Zip((err, data, final) => {
    if (err) {
      rejectDone(err);
      return;
    }
    if (data && data.byteLength > 0) chunks.push(data);
    if (final) resolveDone();
  });

  for (const item of entries) {
    const entry = new ZipPassThrough(item.name);
    zip.add(entry);
    entry.push(item.bytes, true);
  }
  zip.end();
  await donePromise;

  const parts: BlobPart[] = chunks.map(
    (c) => c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer,
  );
  return new Blob(parts, { type: 'application/zip' });
}

/**
 * Mounts PixelForge's dedicated CamScanner-grade Document Scanner workspace inside `container`.
 * Supports OPFS-persisted multi-page sessions, live camera tracking & auto-shutter,
 * WebGL2 4-pass shaders (with Worker CPU fallback), 8-handle precision crop with auto-dodging
 * 2.5x magnifying loupe & magnetic edge snap, 6 filters, direct PDF/ZIP/Share export,
 * and isolated single-item queue focus editing.
 */
export function mountScannerView(
  container: HTMLElement,
  callbacks: ScannerViewCallbacks,
): ScannerViewController {
  // ---- Persistent Session & Runtime State ----
  let manifest: ScannerSessionManifest = createEmptyManifest();
  let sessionLoaded = false;
  let loadingSessionPromise: Promise<void> | null = null;
  let isVisible = false;

  const thumbUrls = new Map<string, string>();
  let activeSourceCanvas: HTMLCanvasElement | null = null;
  let activeSourceRev = 0;
  let activeLoadedPageId: string | null = null;
  let activeConfidence = 0;
  let loadSeq = 0;

  let focusState: ActiveFocusState | null = null;
  let stepMode: ScannerStepMode = 'crop';
  let compareOriginal = false;
  let exportDrawerOpen = false;
  let isBusyImporting = false;
  let isBusyExporting = false;
  let busyExportText = '';
  let sampleCounter = 0;

  // Render coalescing for smooth WebGL2 slider/filter scrubbing
  let previewRenderRaf: number | null = null;
  let previewInFlight = false;
  let previewDirty = false;
  let thumbUpdateTimer: number | null = null;
  let manifestSaveTimer: number | null = null;

  // Live camera state
  let cameraOpen = false;
  let cameraMode: CameraCaptureMode = 'batch';
  let autoShutterEnabled = true;
  let cameraFacing: 'environment' | 'user' = 'environment';
  let cameraStream: MediaStream | null = null;
  let cameraDevicesCount = 0;
  let cameraErrorText: string | null = null;
  let cameraBatchCount = 0;
  let camTrackingTimer: number | null = null;
  let camDetectInFlight = false;
  let camSmoothedQuad: ScanQuad | null = null;
  let camLastQuad: ScanQuad | null = null;
  let camSteadyStartMs = 0;
  let camCooldownUntilMs = 0;

  // Dragging & loupe state
  let activePointerId: number | null = null;
  let activeDragKind: 'corner' | 'edge' | null = null;
  let activeDragIndex = -1;
  let activeDragPoint: ScanPoint | null = null;
  let isSnappedNow = false;

  // ---- Build Static Shell Markup ----
  const filterButtonsHtml = SCAN_FILTER_ORDER.map((id) => {
    const meta = SCAN_FILTER_META[id];
    return `
      <button
        type="button"
        id="scanner-filter-${id}"
        class="scanner-filter-pill"
        data-filter="${id}"
        role="radio"
        aria-checked="false"
      >
        <span class="scanner-filter-swatch scanner-swatch-${id}" aria-hidden="true"></span>
        <span class="scanner-filter-text">
          <span class="scanner-filter-title">${escapeHtml(meta.label)}</span>
          <span class="scanner-filter-desc">${escapeHtml(meta.desc)}</span>
        </span>
      </button>
    `;
  }).join('');

  const aspectChipsHtml = ASPECT_OPTIONS.map(
    (opt) => `
      <button
        type="button"
        class="scanner-aspect-chip"
        data-aspect="${opt.id}"
        role="radio"
        aria-checked="false"
      >
        ${escapeHtml(opt.label)}
      </button>
    `,
  ).join('');

  const qualityChipsHtml = QUALITY_OPTIONS.map(
    (opt) => `
      <button
        type="button"
        class="scanner-export-chip"
        data-export-quality="${opt.id}"
        role="radio"
        aria-checked="false"
      >
        <span>${escapeHtml(opt.label)}</span>
        <span class="mono">${escapeHtml(opt.hint)}</span>
      </button>
    `,
  ).join('');

  container.innerHTML = `
    <input
      type="file"
      id="scanner-file-input"
      multiple
      accept="image/*,application/pdf,.pdf,.heic,.heif,.hif,.jxl,.tif,.tiff,.avif,.webp,.ico,.bmp,.svg"
      style="display: none;"
    />
    <input
      type="file"
      id="scanner-cam-fallback-input"
      accept="image/*"
      capture="environment"
      style="display: none;"
    />

    <div class="scanner-topbar">
      <div class="scanner-topbar-left" id="scanner-session-head">
        <button type="button" class="btn btn-ghost btn-sm" id="scanner-back-converter-btn" aria-label="Back to Converter">
          ← Converter
        </button>
        <div class="scanner-doc-title-group">
          <input
            type="text"
            id="scanner-doc-name"
            class="scanner-doc-name-input"
            aria-label="Document name"
            placeholder="Document name"
          />
          <span class="scanner-session-badge mono" id="scanner-session-badge">0 pages</span>
        </div>
      </div>

      <div class="scanner-topbar-left scanner-focus-head" id="scanner-focus-head" hidden>
        <span class="scanner-focus-pill">Editing Queue Item</span>
        <span class="scanner-focus-name mono" id="scanner-focus-name"></span>
      </div>

      <div class="scanner-topbar-actions" id="scanner-session-actions">
        <button type="button" class="btn btn-coral btn-sm" id="scanner-open-camera-btn">
          Live Camera
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="scanner-import-btn">
          + Import
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="scanner-sample-btn">
          Try Sample
        </button>
        <button type="button" class="btn btn-danger-ghost btn-sm" id="scanner-clear-session-btn" hidden>
          New Doc
        </button>
        <button type="button" class="btn btn-mint btn-sm" id="scanner-export-toggle-btn" disabled>
          Export / Send ▾
        </button>
      </div>

      <div class="scanner-topbar-actions" id="scanner-focus-actions" hidden>
        <button type="button" class="btn btn-ghost btn-sm" id="scanner-focus-cancel-btn">
          ← Back to Queue
        </button>
        <button type="button" class="btn btn-mint btn-sm" id="scanner-focus-save-btn">
          Save Back to Queue
        </button>
      </div>
    </div>

    <div class="scanner-export-drawer" id="scanner-export-drawer" hidden>
      <div class="scanner-export-drawer-grid">
        <div class="scanner-export-field">
          <label class="scanner-section-label" for="scanner-export-doc-name">Document Name</label>
          <input type="text" id="scanner-export-doc-name" class="scanner-doc-name-input scanner-doc-name-full" />
        </div>
        <div class="scanner-export-field">
          <span class="scanner-section-label">PDF Page Size</span>
          <div class="scanner-export-chip-row" role="radiogroup" aria-label="PDF page size">
            <button type="button" class="scanner-export-chip" data-export-size="a4" role="radio">A4</button>
            <button type="button" class="scanner-export-chip" data-export-size="letter" role="radio">US Letter</button>
            <button type="button" class="scanner-export-chip" data-export-size="fit" role="radio">Fit</button>
          </div>
        </div>
        <div class="scanner-export-field">
          <span class="scanner-section-label">Scan Quality</span>
          <div class="scanner-export-chip-row" role="radiogroup" aria-label="Scan quality">
            ${qualityChipsHtml}
          </div>
        </div>
      </div>

      <div class="scanner-export-actions">
        <button type="button" class="btn btn-mint btn-sm" id="scanner-export-pdf-btn">
          Export Multi-Page PDF
        </button>
        <button type="button" class="btn btn-dark btn-sm" id="scanner-export-zip-btn">
          Download Images (.zip)
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="scanner-share-pdf-btn" ${callbacks.supportsFileShare ? '' : 'hidden'}>
          Share PDF
        </button>
        <button type="button" class="btn btn-primary btn-sm" id="scanner-send-queue-btn">
          Send Pages to Queue
        </button>
        <button type="button" class="btn btn-ghost btn-sm" id="scanner-open-book-btn">
          Open in Book Studio
        </button>
        <span class="scanner-export-status mono" id="scanner-export-status"></span>
      </div>
    </div>

    <!-- Empty Session Hub -->
    <div class="scanner-hub" id="scanner-hub">
      <div class="scanner-hub-hero">
        <span class="scanner-hub-kicker">CamScanner Studio · 100% Local WebGL2 + Worker CV</span>
        <h2 class="scanner-hub-title">Scan documents with automatic edge lock &amp; shadow removal</h2>
        <p class="scanner-hub-copy">
          Perspective rectification, 6 signature enhancement filters, 2.5× magnifying loupe,
          live camera auto-shutter, and persistent multi-page OPFS sessions — zero uploads.
        </p>
      </div>

      <div class="scanner-hub-cards">
        <button type="button" class="scanner-hub-card scanner-hub-card-coral" id="scanner-hub-camera-btn">
          <span class="scanner-hub-card-icon" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
              <circle cx="12" cy="13" r="3" />
            </svg>
          </span>
          <span class="scanner-hub-card-title">Live Camera</span>
          <span class="scanner-hub-card-desc">Real-time border tracking with toggleable 0.8s Auto-Shutter &amp; Batch capture.</span>
        </button>

        <button type="button" class="scanner-hub-card scanner-hub-card-blue" id="scanner-hub-import-btn">
          <span class="scanner-hub-card-icon" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
          </span>
          <span class="scanner-hub-card-title">Import Photos or PDF</span>
          <span class="scanner-hub-card-desc">Drop files anywhere here — supports JPEG, PNG, HEIC, TIFF, WebP, JXL, and PDFs.</span>
        </button>

        <button type="button" class="scanner-hub-card scanner-hub-card-mint" id="scanner-hub-sample-btn">
          <span class="scanner-hub-card-icon" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
              <polyline points="14 2 14 8 20 8" />
              <line x1="8" y1="13" x2="16" y2="13" />
              <line x1="8" y1="17" x2="13" y2="17" />
            </svg>
          </span>
          <span class="scanner-hub-card-title">Try Document Sample</span>
          <span class="scanner-hub-card-desc">Generate a skewed, shadowed A4 invoice locally to test edge lock &amp; Magic Color.</span>
        </button>
      </div>
    </div>

    <!-- Live Camera Viewfinder -->
    <div class="scanner-camera-stage" id="scanner-camera-stage" hidden>
      <div class="scanner-cam-top-hud">
        <button type="button" class="btn btn-dark btn-sm" id="scanner-cam-close-btn">← Close Camera</button>
        <div class="scanner-cam-toggles">
          <div class="scanner-cam-seg" role="group" aria-label="Capture mode">
            <button type="button" class="scanner-cam-seg-btn" id="scanner-cam-mode-single" data-cam-mode="single">Single</button>
            <button type="button" class="scanner-cam-seg-btn active" id="scanner-cam-mode-batch" data-cam-mode="batch">Batch</button>
          </div>
          <button type="button" class="btn btn-dark btn-sm scanner-cam-autoshutter-btn active" id="scanner-cam-autoshutter-btn" aria-pressed="true">
            Auto-Shutter: ON
          </button>
          <button type="button" class="btn btn-dark btn-sm" id="scanner-cam-flip-btn" hidden>
            Flip
          </button>
        </div>
      </div>

      <div class="scanner-cam-viewport" id="scanner-cam-viewport">
        <video id="scanner-cam-video" class="scanner-cam-video" playsinline muted autoplay></video>
        <svg id="scanner-cam-overlay" class="scanner-cam-overlay" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
          <polygon id="scanner-cam-poly" class="scanner-cam-poly" points=""></polygon>
          <path id="scanner-cam-brackets" class="scanner-cam-brackets" d=""></path>
        </svg>
        <div class="scanner-cam-status-pill mono" id="scanner-cam-status">Searching for document…</div>
        <div class="scanner-cam-fallback" id="scanner-cam-fallback" hidden>
          <h3>Camera Unavailable</h3>
          <p id="scanner-cam-fallback-msg">Camera permission was blocked or no video device is available in this browser.</p>
          <div class="scanner-cam-fallback-actions">
            <button type="button" class="btn btn-primary btn-sm" id="scanner-cam-fallback-file-btn">Choose / Capture File</button>
            <button type="button" class="btn btn-mint btn-sm" id="scanner-cam-fallback-sample-btn">Load Document Sample</button>
            <button type="button" class="btn btn-ghost btn-sm" id="scanner-cam-fallback-close-btn">Back to Studio</button>
          </div>
        </div>
      </div>

      <div class="scanner-cam-bottom-hud">
        <button type="button" class="btn btn-dark btn-sm" id="scanner-cam-done-btn" hidden>
          Done (0) →
        </button>
        <button type="button" class="scanner-cam-shutter-btn" id="scanner-cam-shutter-btn" aria-label="Capture document page">
          <svg class="scanner-shutter-ring" viewBox="0 0 84 84" aria-hidden="true">
            <circle class="scanner-shutter-ring-bg" cx="42" cy="42" r="38" />
            <circle class="scanner-shutter-ring-fg" id="scanner-shutter-ring-fg" cx="42" cy="42" r="38" />
          </svg>
          <span class="scanner-shutter-inner"></span>
        </button>
        <button type="button" class="btn btn-dark btn-sm" id="scanner-cam-upload-btn">
          Device File
        </button>
      </div>
    </div>

    <!-- Active 3-Pane CamScanner Workspace -->
    <div class="scanner-workspace" id="scanner-workspace" hidden>
      <!-- Left Multi-Page Deck -->
      <aside class="scanner-deck-rail" id="scanner-deck-rail" aria-label="Scanned pages">
        <div class="scanner-deck-head">
          <span class="scanner-section-label">Pages</span>
          <span class="mono scanner-deck-count" id="scanner-deck-count">0</span>
        </div>
        <div class="scanner-deck-list" id="scanner-deck-list"></div>
        <div class="scanner-deck-foot">
          <button type="button" class="btn btn-ghost btn-xs" id="scanner-deck-add-btn">+ Add Page</button>
          <button type="button" class="btn btn-ghost btn-xs" id="scanner-deck-sample2-btn">+ Sample P2</button>
        </div>
      </aside>

      <!-- Center Stage -->
      <section class="scanner-stage-pane" aria-label="Document preview stage">
        <div class="scanner-stage-toolbar">
          <div class="scanner-step-tabs" role="tablist" aria-label="Scanner step">
            <button type="button" id="scanner-step-crop" class="scanner-step-tab active" role="tab" aria-selected="true">
              1. Crop &amp; Perspective
            </button>
            <button type="button" id="scanner-step-enhance" class="scanner-step-tab" role="tab" aria-selected="false">
              2. Enhance &amp; Filter
            </button>
          </div>
          <div class="scanner-stage-meta">
            <span class="scanner-output-badge mono" id="scanner-output-badge">—</span>
            <button type="button" class="btn btn-ghost btn-xs scanner-compare-btn" id="scanner-hold-compare-btn" hidden>
              Hold to Compare
            </button>
          </div>
        </div>

        <div class="scanner-stage-canvas-area">
          <div class="scanner-loading-overlay" id="scanner-loading-overlay" hidden>
            <p class="scanner-loading-text" id="scanner-loading-text">Loading page…</p>
          </div>

          <div class="scanner-crop-stage" id="scanner-crop-stage">
            <div class="scanner-canvas-wrap" id="scanner-canvas-wrap">
              <canvas class="scanner-canvas scanner-source-canvas" id="scanner-source-canvas"></canvas>
              <svg class="scanner-overlay" id="scanner-overlay-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
                <path class="scanner-overlay-dim" id="scanner-overlay-dim" fill-rule="evenodd" d=""></path>
                <g class="scanner-overlay-edges" id="scanner-overlay-edges"></g>
                <line class="scanner-overlay-grid" id="scanner-grid-0" />
                <line class="scanner-overlay-grid" id="scanner-grid-1" />
                <line class="scanner-overlay-grid" id="scanner-grid-2" />
                <line class="scanner-overlay-grid" id="scanner-grid-3" />
                <polygon class="scanner-overlay-border" id="scanner-overlay-border" points=""></polygon>
              </svg>
              ${[0, 1, 2, 3]
                .map(
                  (i) => `
                  <button type="button" class="scanner-edge-handle" data-edge="${i}" aria-label="${EDGE_LABELS[i]}">
                    <span class="scanner-edge-pill" aria-hidden="true"></span>
                  </button>`,
                )
                .join('')}
              ${[0, 1, 2, 3]
                .map(
                  (i) => `
                  <button type="button" class="scanner-handle" data-corner="${i}" aria-label="${CORNER_LABELS[i]}">
                    <span class="scanner-handle-dot" aria-hidden="true"></span>
                  </button>`,
                )
                .join('')}
            </div>

            <!-- Auto-dodging 2.5x magnifying loupe -->
            <div class="scanner-loupe" id="scanner-loupe" hidden aria-hidden="true">
              <canvas id="scanner-loupe-canvas" width="132" height="132"></canvas>
              <span class="scanner-loupe-crosshair"></span>
              <span class="scanner-loupe-tag mono">2.5×</span>
            </div>
          </div>

          <div class="scanner-preview-stage" id="scanner-preview-stage" hidden>
            <canvas class="scanner-canvas scanner-preview-canvas" id="scanner-preview-canvas"></canvas>
            <div class="scanner-compare-banner mono" id="scanner-compare-banner" hidden>
              ORIGINAL (Unfiltered)
            </div>
          </div>
        </div>
      </section>

      <!-- Right Inspector Controls -->
      <aside class="scanner-inspector-pane" aria-label="Scanner controls">
        <div class="scanner-inspector-scroll">
          <section class="scanner-control-section">
            <h3 class="scanner-section-label">Geometry &amp; Perspective</h3>
            <div class="scanner-quick-actions">
              <button type="button" class="btn btn-ghost btn-sm" id="scanner-auto-detect-btn">Auto-Detect</button>
              <button type="button" class="btn btn-ghost btn-sm" id="scanner-full-frame-btn">Full Frame</button>
              <button type="button" class="btn btn-ghost btn-sm" id="scanner-rotate-btn">Rotate 90°</button>
            </div>
            <div class="scanner-detect-meta mono" id="scanner-detect-meta">Edge confidence: —</div>
            <div class="scanner-aspect-row" role="radiogroup" aria-label="Output aspect ratio">
              ${aspectChipsHtml}
            </div>
          </section>

          <section class="scanner-control-section">
            <h3 class="scanner-section-label">Enhancement Filter (6)</h3>
            <div class="scanner-filter-group" role="radiogroup" aria-label="Document enhancement filter">
              ${filterButtonsHtml}
            </div>
          </section>

          <section class="scanner-control-section">
            <div class="scanner-section-head-row">
              <h3 class="scanner-section-label">Fine-Tune</h3>
              <button type="button" class="btn btn-ghost btn-xs" id="scanner-reset-tone-btn">Reset</button>
            </div>
            <label class="scanner-slider-row">
              <div class="scanner-slider-meta">
                <span>Contrast</span>
                <span class="mono" id="scanner-contrast-val">0</span>
              </div>
              <input type="range" id="scanner-contrast-slider" min="-50" max="50" step="1" value="0" />
            </label>
            <label class="scanner-slider-row">
              <div class="scanner-slider-meta">
                <span>Brightness</span>
                <span class="mono" id="scanner-brightness-val">0</span>
              </div>
              <input type="range" id="scanner-brightness-slider" min="-50" max="50" step="1" value="0" />
            </label>
            <label class="scanner-slider-row">
              <div class="scanner-slider-meta">
                <span>Text Sharpen</span>
                <span class="mono" id="scanner-sharpen-val">35</span>
              </div>
              <input type="range" id="scanner-sharpen-slider" min="0" max="100" step="1" value="35" />
            </label>
          </section>

          <section class="scanner-control-section" id="scanner-batch-apply-section" hidden>
            <button type="button" class="btn btn-primary btn-sm scanner-apply-all-btn" id="scanner-apply-all-btn">
              Apply Filter &amp; Tone to All Pages
            </button>
          </section>
        </div>
      </aside>
    </div>
  `;

  // ---- Query DOM References ----
  const fileInput = container.querySelector<HTMLInputElement>('#scanner-file-input')!;
  const camFallbackInput = container.querySelector<HTMLInputElement>('#scanner-cam-fallback-input')!;

  const sessionHead = container.querySelector<HTMLElement>('#scanner-session-head')!;
  const focusHead = container.querySelector<HTMLElement>('#scanner-focus-head')!;
  const focusNameEl = container.querySelector<HTMLElement>('#scanner-focus-name')!;
  const sessionActions = container.querySelector<HTMLElement>('#scanner-session-actions')!;
  const focusActions = container.querySelector<HTMLElement>('#scanner-focus-actions')!;

  const docNameInput = container.querySelector<HTMLInputElement>('#scanner-doc-name')!;
  const exportDocNameInput = container.querySelector<HTMLInputElement>('#scanner-export-doc-name')!;
  const sessionBadge = container.querySelector<HTMLElement>('#scanner-session-badge')!;
  const clearSessionBtn = container.querySelector<HTMLButtonElement>('#scanner-clear-session-btn')!;
  const exportToggleBtn = container.querySelector<HTMLButtonElement>('#scanner-export-toggle-btn')!;
  const exportDrawer = container.querySelector<HTMLElement>('#scanner-export-drawer')!;
  const exportStatusEl = container.querySelector<HTMLElement>('#scanner-export-status')!;

  const hubEl = container.querySelector<HTMLElement>('#scanner-hub')!;
  const cameraStageEl = container.querySelector<HTMLElement>('#scanner-camera-stage')!;
  const workspaceEl = container.querySelector<HTMLElement>('#scanner-workspace')!;

  const camVideo = container.querySelector<HTMLVideoElement>('#scanner-cam-video')!;
  const camPoly = container.querySelector<SVGPolygonElement>('#scanner-cam-poly')!;
  const camBrackets = container.querySelector<SVGPathElement>('#scanner-cam-brackets')!;
  const camStatusEl = container.querySelector<HTMLElement>('#scanner-cam-status')!;
  const camFallbackEl = container.querySelector<HTMLElement>('#scanner-cam-fallback')!;
  const camFallbackMsgEl = container.querySelector<HTMLElement>('#scanner-cam-fallback-msg')!;
  const camAutoShutterBtn = container.querySelector<HTMLButtonElement>('#scanner-cam-autoshutter-btn')!;
  const camFlipBtn = container.querySelector<HTMLButtonElement>('#scanner-cam-flip-btn')!;
  const camDoneBtn = container.querySelector<HTMLButtonElement>('#scanner-cam-done-btn')!;
  const camModeSingleBtn = container.querySelector<HTMLButtonElement>('#scanner-cam-mode-single')!;
  const camModeBatchBtn = container.querySelector<HTMLButtonElement>('#scanner-cam-mode-batch')!;
  const shutterRingFg = container.querySelector<SVGCircleElement>('#scanner-shutter-ring-fg')!;

  const deckRail = container.querySelector<HTMLElement>('#scanner-deck-rail')!;
  const deckCountEl = container.querySelector<HTMLElement>('#scanner-deck-count')!;
  const deckListEl = container.querySelector<HTMLElement>('#scanner-deck-list')!;

  const stepCropBtn = container.querySelector<HTMLButtonElement>('#scanner-step-crop')!;
  const stepEnhanceBtn = container.querySelector<HTMLButtonElement>('#scanner-step-enhance')!;
  const outputBadgeEl = container.querySelector<HTMLElement>('#scanner-output-badge')!;
  const holdCompareBtn = container.querySelector<HTMLButtonElement>('#scanner-hold-compare-btn')!;
  const compareBannerEl = container.querySelector<HTMLElement>('#scanner-compare-banner')!;
  const loadingOverlay = container.querySelector<HTMLElement>('#scanner-loading-overlay')!;
  const loadingText = container.querySelector<HTMLElement>('#scanner-loading-text')!;

  const cropStage = container.querySelector<HTMLElement>('#scanner-crop-stage')!;
  const canvasWrap = container.querySelector<HTMLElement>('#scanner-canvas-wrap')!;
  const sourceCanvasEl = container.querySelector<HTMLCanvasElement>('#scanner-source-canvas')!;
  const overlayDimPath = container.querySelector<SVGPathElement>('#scanner-overlay-dim')!;
  const overlayEdgesGroup = container.querySelector<SVGGElement>('#scanner-overlay-edges')!;
  const overlayBorder = container.querySelector<SVGPolygonElement>('#scanner-overlay-border')!;
  const gridLines = [0, 1, 2, 3].map(
    (i) => container.querySelector<SVGLineElement>(`#scanner-grid-${i}`)!,
  );
  const cornerHandles = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button.scanner-handle[data-corner]'),
  );
  const edgeHandles = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button.scanner-edge-handle[data-edge]'),
  );

  const loupeEl = container.querySelector<HTMLElement>('#scanner-loupe')!;
  const loupeCanvas = container.querySelector<HTMLCanvasElement>('#scanner-loupe-canvas')!;

  const previewStage = container.querySelector<HTMLElement>('#scanner-preview-stage')!;
  const previewCanvas = container.querySelector<HTMLCanvasElement>('#scanner-preview-canvas')!;

  const detectMetaEl = container.querySelector<HTMLElement>('#scanner-detect-meta')!;
  const contrastSlider = container.querySelector<HTMLInputElement>('#scanner-contrast-slider')!;
  const brightnessSlider = container.querySelector<HTMLInputElement>('#scanner-brightness-slider')!;
  const sharpenSlider = container.querySelector<HTMLInputElement>('#scanner-sharpen-slider')!;
  const contrastValEl = container.querySelector<HTMLElement>('#scanner-contrast-val')!;
  const brightnessValEl = container.querySelector<HTMLElement>('#scanner-brightness-val')!;
  const sharpenValEl = container.querySelector<HTMLElement>('#scanner-sharpen-val')!;
  const batchApplySection = container.querySelector<HTMLElement>('#scanner-batch-apply-section')!;
  const applyAllBtn = container.querySelector<HTMLButtonElement>('#scanner-apply-all-btn')!;

  const filterBtns = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button.scanner-filter-pill[data-filter]'),
  );
  const aspectChips = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button.scanner-aspect-chip[data-aspect]'),
  );
  const exportSizeChips = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[data-export-size]'),
  );
  const exportQualityChips = Array.from(
    container.querySelectorAll<HTMLButtonElement>('button[data-export-quality]'),
  );
  const exportPdfBtn = container.querySelector<HTMLButtonElement>('#scanner-export-pdf-btn')!;
  const exportZipBtn = container.querySelector<HTMLButtonElement>('#scanner-export-zip-btn')!;
  const sharePdfBtn = container.querySelector<HTMLButtonElement>('#scanner-share-pdf-btn')!;
  const sendQueueBtn = container.querySelector<HTMLButtonElement>('#scanner-send-queue-btn')!;
  const openBookBtn = container.querySelector<HTMLButtonElement>('#scanner-open-book-btn')!;

  // ---- Active Context Accessors (Session vs Isolated Focus Mode) ----
  const getActivePage = (): ScannerPageRecord | null => {
    if (focusState) return null;
    if (!manifest.activePageId) return manifest.pages[0] ?? null;
    return manifest.pages.find((p) => p.id === manifest.activePageId) ?? manifest.pages[0] ?? null;
  };

  const getActiveQuad = (): ScanQuad => {
    if (focusState) return focusState.quad;
    return getActivePage()?.quad ?? DEFAULT_INSET_QUAD;
  };

  const getActiveEdges = (): ScanEdgeSegment[] => {
    if (focusState) return focusState.edges;
    return getActivePage()?.edges ?? [];
  };

  const getActiveSettings = (): ScanEnhanceSettings => {
    if (focusState) return focusState.settings;
    return getActivePage()?.settings ?? DEFAULT_SCAN_SETTINGS;
  };

  const setActiveQuad = (nextQuad: ScanQuad): void => {
    if (focusState) {
      focusState.quad = cloneQuad(nextQuad);
      return;
    }
    const page = getActivePage();
    if (!page) return;
    page.quad = cloneQuad(nextQuad);
    scheduleManifestSave();
    scheduleActiveThumbRefresh();
  };

  const scheduleManifestSave = (): void => {
    if (focusState) return;
    if (manifestSaveTimer !== null) {
      window.clearTimeout(manifestSaveTimer);
    }
    manifestSaveTimer = window.setTimeout(() => {
      manifestSaveTimer = null;
      void scannerStorage.saveManifest(manifest);
    }, 180);
  };

  // ---- UI Sync Helpers ----
  const syncTopbarAndViews = (): void => {
    const inFocus = focusState !== null;
    const hasPages = manifest.pages.length > 0;

    sessionHead.hidden = inFocus;
    sessionActions.hidden = inFocus;
    focusHead.hidden = !inFocus;
    focusActions.hidden = !inFocus;

    if (inFocus && focusState) {
      focusNameEl.textContent = focusState.item.name;
      exportDrawerOpen = false;
    } else {
      if (docNameInput.value !== manifest.docName) docNameInput.value = manifest.docName;
      if (exportDocNameInput.value !== manifest.docName) exportDocNameInput.value = manifest.docName;
      const n = manifest.pages.length;
      const opfsTag = scannerStorage.isUsingOpfs() ? ' · OPFS Saved' : '';
      sessionBadge.textContent = `${n} ${n === 1 ? 'page' : 'pages'}${n > 0 ? opfsTag : ''}`;
      clearSessionBtn.hidden = n === 0;
      exportToggleBtn.disabled = n === 0 || isBusyExporting;
    }

    exportDrawer.hidden = !exportDrawerOpen || inFocus || !hasPages;
    hubEl.hidden = inFocus || hasPages || cameraOpen;
    cameraStageEl.hidden = !cameraOpen;
    workspaceEl.hidden = cameraOpen || (!inFocus && !hasPages);
    deckRail.hidden = inFocus;
    workspaceEl.classList.toggle('is-focus-mode', inFocus);

    const showBatchApply = !inFocus && manifest.pages.length > 1;
    batchApplySection.hidden = !showBatchApply;
    if (showBatchApply) {
      applyAllBtn.textContent = `Apply Filter & Tone to All ${manifest.pages.length} Pages`;
    }

    // Export chips
    exportSizeChips.forEach((chip) => {
      const active = chip.dataset.exportSize === manifest.exportPageSize;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-checked', String(active));
    });
    exportQualityChips.forEach((chip) => {
      const active = chip.dataset.exportQuality === manifest.exportQuality;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-checked', String(active));
    });

    exportStatusEl.textContent = isBusyExporting ? busyExportText : '';
    exportPdfBtn.disabled = isBusyExporting || !hasPages;
    exportZipBtn.disabled = isBusyExporting || !hasPages;
    sharePdfBtn.disabled = isBusyExporting || !hasPages;
    sendQueueBtn.disabled = isBusyExporting || !hasPages;
    openBookBtn.disabled = isBusyExporting || !hasPages;
  };

  const syncInspectorControls = (): void => {
    const s = getActiveSettings();
    filterBtns.forEach((btn) => {
      const active = btn.dataset.filter === s.filter;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    });
    aspectChips.forEach((chip) => {
      const active = chip.dataset.aspect === s.aspectPreset;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-checked', String(active));
    });
    contrastSlider.value = String(s.contrast);
    brightnessSlider.value = String(s.brightness);
    sharpenSlider.value = String(s.sharpen);
    contrastValEl.textContent = formatSigned(s.contrast);
    brightnessValEl.textContent = formatSigned(s.brightness);
    sharpenValEl.textContent = String(s.sharpen);

    const confPct = Math.round(activeConfidence * 100);
    detectMetaEl.textContent =
      confPct > 0 ? `Edge confidence: ${confPct}%` : 'Edge confidence: manual / inset';
  };

  const syncOutputBadge = (): void => {
    if (!activeSourceCanvas) {
      outputBadgeEl.textContent = '—';
      return;
    }
    const q = getActiveQuad();
    const s = getActiveSettings();
    const maxEdge = SCAN_QUALITY_MAX_EDGE[manifest.exportQuality] ?? 2400;
    const dims = computeRectifiedDimensions(
      q,
      activeSourceCanvas.width,
      activeSourceCanvas.height,
      s.aspectPreset,
      maxEdge,
    );
    const lbl = compareOriginal ? 'ORIGINAL' : SCAN_FILTER_META[s.filter].label;
    outputBadgeEl.textContent = `${dims.width} × ${dims.height} px · ${aspectLabel(s.aspectPreset)} · ${lbl}`;
  };

  const setStepMode = (next: ScannerStepMode): void => {
    stepMode = next;
    const isCrop = next === 'crop';
    stepCropBtn.classList.toggle('active', isCrop);
    stepCropBtn.setAttribute('aria-selected', String(isCrop));
    stepEnhanceBtn.classList.toggle('active', !isCrop);
    stepEnhanceBtn.setAttribute('aria-selected', String(!isCrop));

    cropStage.hidden = !isCrop;
    previewStage.hidden = isCrop;
    holdCompareBtn.hidden = isCrop;
    if (isCrop) {
      compareOriginal = false;
      compareBannerEl.hidden = true;
      window.requestAnimationFrame(() => {
        fitCropFrame();
        renderQuadOverlay();
      });
    } else {
      schedulePreviewRender();
    }
    syncOutputBadge();
  };

  // ---- Deck Thumbnails Rendering ----
  const renderDeckList = (): void => {
    deckCountEl.textContent = String(manifest.pages.length);
    if (focusState) return;
    const activeId = getActivePage()?.id ?? null;
    const total = manifest.pages.length;

    const fragment = document.createDocumentFragment();
    manifest.pages.forEach((page, idx) => {
      const card = document.createElement('div');
      card.className = `scanner-deck-item${page.id === activeId ? ' active' : ''}`;
      card.dataset.pageId = page.id;

      const thumbUrl = thumbUrls.get(page.id);
      const filterShort = SCAN_FILTER_META[page.settings.filter].shortLabel;

      card.innerHTML = `
        <button type="button" class="scanner-deck-select" data-deck-action="select" aria-label="Edit page ${idx + 1}">
          <div class="scanner-deck-thumb">
            ${thumbUrl ? `<img src="${thumbUrl}" alt="Page ${idx + 1}" />` : `<span class="mono">${idx + 1}</span>`}
          </div>
          <div class="scanner-deck-meta">
            <span class="scanner-deck-num mono">P${idx + 1}</span>
            <span class="scanner-deck-filter mono">${escapeHtml(filterShort)}</span>
          </div>
        </button>
        <div class="scanner-deck-controls">
          <button type="button" class="scanner-deck-ctrl" data-deck-action="up" ${idx === 0 ? 'disabled' : ''} aria-label="Move page ${idx + 1} up">↑</button>
          <button type="button" class="scanner-deck-ctrl" data-deck-action="down" ${idx >= total - 1 ? 'disabled' : ''} aria-label="Move page ${idx + 1} down">↓</button>
          <button type="button" class="scanner-deck-ctrl scanner-deck-del" data-deck-action="delete" aria-label="Delete page ${idx + 1}">×</button>
        </div>
      `;
      fragment.appendChild(card);
    });
    deckListEl.replaceChildren(fragment);
  };

  // ---- Crop Frame Sizing, Overlay & Auto-Dodging 2.5x Loupe ----
  const fitCropFrame = (): void => {
    if (!activeSourceCanvas || cropStage.hidden) return;
    const rect = cropStage.getBoundingClientRect();
    const availW = Math.max(80, rect.width - 36);
    const availH = Math.max(80, rect.height - 36);
    const scale = Math.min(availW / activeSourceCanvas.width, availH / activeSourceCanvas.height);
    const drawW = Math.max(40, Math.floor(activeSourceCanvas.width * scale));
    const drawH = Math.max(40, Math.floor(activeSourceCanvas.height * scale));
    canvasWrap.style.width = `${drawW}px`;
    canvasWrap.style.height = `${drawH}px`;
  };

  const drawActiveSourceToCropCanvas = (): void => {
    if (!activeSourceCanvas) return;
    sourceCanvasEl.width = activeSourceCanvas.width;
    sourceCanvasEl.height = activeSourceCanvas.height;
    const ctx = sourceCanvasEl.getContext('2d');
    ctx?.drawImage(activeSourceCanvas, 0, 0);
  };

  const renderQuadOverlay = (): void => {
    const quad = getActiveQuad();
    overlayBorder.setAttribute('points', svgPoints(quad));
    overlayBorder.classList.toggle('is-snapped', isSnappedNow);

    const outer = 'M0,0 H1000 V1000 H0 Z';
    const inner = `M${(quad[0].x * 1000).toFixed(1)},${(quad[0].y * 1000).toFixed(1)} L${(quad[1].x * 1000).toFixed(1)},${(quad[1].y * 1000).toFixed(1)} L${(quad[2].x * 1000).toFixed(1)},${(quad[2].y * 1000).toFixed(1)} L${(quad[3].x * 1000).toFixed(1)},${(quad[3].y * 1000).toFixed(1)} Z`;
    overlayDimPath.setAttribute('d', `${outer} ${inner}`);

    const lerpPt = (a: ScanPoint, b: ScanPoint, t: number): ScanPoint => ({
      x: (a.x + (b.x - a.x) * t) * 1000,
      y: (a.y + (b.y - a.y) * t) * 1000,
    });

    [1 / 3, 2 / 3].forEach((t, idx) => {
      const top = lerpPt(quad[0], quad[1], t);
      const bot = lerpPt(quad[3], quad[2], t);
      gridLines[idx].setAttribute('x1', top.x.toFixed(1));
      gridLines[idx].setAttribute('y1', top.y.toFixed(1));
      gridLines[idx].setAttribute('x2', bot.x.toFixed(1));
      gridLines[idx].setAttribute('y2', bot.y.toFixed(1));

      const left = lerpPt(quad[0], quad[3], t);
      const right = lerpPt(quad[1], quad[2], t);
      gridLines[idx + 2].setAttribute('x1', left.x.toFixed(1));
      gridLines[idx + 2].setAttribute('y1', left.y.toFixed(1));
      gridLines[idx + 2].setAttribute('x2', right.x.toFixed(1));
      gridLines[idx + 2].setAttribute('y2', right.y.toFixed(1));
    });

    // Show faint detected edge guides only while dragging for clean precision feedback
    const edges = activeDragKind ? getActiveEdges() : [];
    if (edges.length > 0) {
      const lines = edges.slice(0, 12).map(
        (e) =>
          `<line x1="${(e.x1 * 1000).toFixed(1)}" y1="${(e.y1 * 1000).toFixed(1)}" x2="${(e.x2 * 1000).toFixed(1)}" y2="${(e.y2 * 1000).toFixed(1)}" />`,
      );
      overlayEdgesGroup.innerHTML = lines.join('');
    } else {
      overlayEdgesGroup.innerHTML = '';
    }

    for (let i = 0; i < 4; i++) {
      cornerHandles[i].style.left = `${(quad[i].x * 100).toFixed(3)}%`;
      cornerHandles[i].style.top = `${(quad[i].y * 100).toFixed(3)}%`;
      cornerHandles[i].classList.toggle('is-snapped', isSnappedNow && activeDragKind === 'corner' && activeDragIndex === i);
    }

    // Edge midpoint pill handles rotated to match rendered edge angle
    const wrapRect = canvasWrap.getBoundingClientRect();
    const rw = wrapRect.width || activeSourceCanvas?.width || 1;
    const rh = wrapRect.height || activeSourceCanvas?.height || 1;
    for (let i = 0; i < 4; i++) {
      const a = quad[i];
      const b = quad[(i + 1) % 4];
      const mx = (a.x + b.x) * 0.5;
      const my = (a.y + b.y) * 0.5;
      const deg = (Math.atan2((b.y - a.y) * rh, (b.x - a.x) * rw) * 180) / Math.PI;
      edgeHandles[i].style.left = `${(mx * 100).toFixed(3)}%`;
      edgeHandles[i].style.top = `${(my * 100).toFixed(3)}%`;
      edgeHandles[i].style.transform = `translate(-50%, -50%) rotate(${deg.toFixed(1)}deg)`;
      edgeHandles[i].classList.toggle('is-snapped', isSnappedNow && activeDragKind === 'edge' && activeDragIndex === i);
    }
  };

  const renderLoupe = (pt: ScanPoint | null): void => {
    if (!pt || !activeSourceCanvas || !activeDragKind) {
      loupeEl.hidden = true;
      return;
    }

    loupeEl.hidden = false;
    const dodgeRight = pt.x < 0.38 && pt.y < 0.38;
    loupeEl.classList.toggle('is-dodged-right', dodgeRight);
    loupeEl.classList.toggle('is-snapped', isSnappedNow);

    const ctx = loupeCanvas.getContext('2d');
    if (!ctx) return;
    const size = loupeCanvas.width;
    ctx.clearRect(0, 0, size, size);
    ctx.fillStyle = '#181c22';
    ctx.fillRect(0, 0, size, size);

    const wrapRect = canvasWrap.getBoundingClientRect();
    const dispScaleX = activeSourceCanvas.width / Math.max(1, wrapRect.width);
    const dispScaleY = activeSourceCanvas.height / Math.max(1, wrapRect.height);
    const zoom = 2.5;
    const srcSpanX = (size / zoom) * dispScaleX;
    const srcSpanY = (size / zoom) * dispScaleY;
    const centerX = pt.x * activeSourceCanvas.width;
    const centerY = pt.y * activeSourceCanvas.height;

    const sx = centerX - srcSpanX * 0.5;
    const sy = centerY - srcSpanY * 0.5;

    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(activeSourceCanvas, sx, sy, srcSpanX, srcSpanY, 0, 0, size, size);

    // Overlay live quad polygon lines inside the loupe
    const quad = getActiveQuad();
    ctx.save();
    ctx.strokeStyle = isSnappedNow ? '#0da68a' : '#1e7cff';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    for (let i = 0; i < 4; i++) {
      const lx = ((quad[i].x * activeSourceCanvas.width - sx) / srcSpanX) * size;
      const ly = ((quad[i].y * activeSourceCanvas.height - sy) / srcSpanY) * size;
      if (i === 0) ctx.moveTo(lx, ly);
      else ctx.lineTo(lx, ly);
    }
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  };

  // ---- Enhance Preview Rendering (WebGL2 + Coalesced CPU Fallback) ----
  const flushPreviewRender = async (): Promise<void> => {
    if (previewInFlight || !activeSourceCanvas || stepMode !== 'enhance') {
      previewDirty = true;
      return;
    }
    previewInFlight = true;
    previewDirty = false;
    try {
      await scannerGpuRenderer.renderToCanvas(
        previewCanvas,
        activeSourceCanvas,
        activeSourceRev,
        getActiveQuad(),
        getActiveSettings(),
        PREVIEW_MAX_EDGE,
        compareOriginal,
      );
      compareBannerEl.hidden = !compareOriginal;
      syncOutputBadge();
    } catch (err) {
      callbacks.onToast(
        err instanceof Error ? err.message : 'Unable to render scan preview.',
      );
    } finally {
      previewInFlight = false;
      if (previewDirty && stepMode === 'enhance' && activeSourceCanvas) {
        schedulePreviewRender();
      }
    }
  };

  const schedulePreviewRender = (): void => {
    if (stepMode !== 'enhance') return;
    if (previewRenderRaf !== null) return;
    previewRenderRaf = window.requestAnimationFrame(() => {
      previewRenderRaf = null;
      void flushPreviewRender();
    });
  };

  // ---- Thumbnail Refresh (Session Deck) ----
  const scheduleActiveThumbRefresh = (): void => {
    if (focusState || !activeSourceCanvas) return;
    const page = getActivePage();
    if (!page) return;
    const pageId = page.id;

    if (thumbUpdateTimer !== null) {
      window.clearTimeout(thumbUpdateTimer);
    }
    thumbUpdateTimer = window.setTimeout(() => {
      thumbUpdateTimer = null;
      if (focusState || !activeSourceCanvas) return;
      const curPage = getActivePage();
      if (!curPage || curPage.id !== pageId) return;

      const tmp = document.createElement('canvas');
      void (async () => {
        try {
          await scannerGpuRenderer.renderToCanvas(
            tmp,
            activeSourceCanvas,
            activeSourceRev,
            curPage.quad,
            curPage.settings,
            260,
            false,
          );
          const thumbBlob = await renderCanvasThumbnailBlob(tmp, 200);
          if (!thumbBlob) return;
          await scannerStorage.saveBlob(curPage.thumbKey, thumbBlob);
          const prev = thumbUrls.get(curPage.id);
          if (prev) URL.revokeObjectURL(prev);
          thumbUrls.set(curPage.id, URL.createObjectURL(thumbBlob));
          renderDeckList();
        } catch {
          // Non-fatal thumbnail refresh failure
        } finally {
          releaseCanvas(tmp);
        }
      })();
    }, 240);
  };

  const refreshThumbForPage = async (page: ScannerPageRecord): Promise<void> => {
    const srcBlob = await scannerStorage.readBlob(page.sourceKey, page.sourceMime);
    if (!srcBlob) return;
    let srcCanvas: HTMLCanvasElement | null = null;
    const outCanvas = document.createElement('canvas');
    try {
      const hdr = await inspectImageHeader(
        new File([srcBlob], page.name, { type: page.sourceMime }),
      );
      srcCanvas = await loadScannerBlobCanvas(
        srcBlob,
        page.name,
        hdr.format,
        callbacks.workerPool,
        callbacks.getConversionOptions(),
        page.rotation,
        1200,
      );
      await scannerGpuRenderer.renderToCanvas(
        outCanvas,
        srcCanvas,
        Math.random(),
        page.quad,
        page.settings,
        260,
        false,
      );
      const thumbBlob = await renderCanvasThumbnailBlob(outCanvas, 200);
      if (thumbBlob) {
        await scannerStorage.saveBlob(page.thumbKey, thumbBlob);
        const prev = thumbUrls.get(page.id);
        if (prev) URL.revokeObjectURL(prev);
        thumbUrls.set(page.id, URL.createObjectURL(thumbBlob));
      }
    } catch {
      // Ignore single thumbnail refresh error
    } finally {
      releaseCanvas(srcCanvas);
      releaseCanvas(outCanvas);
    }
  };

  // ---- Loading Active Page into Editor Stage ----
  const loadActiveSessionPage = async (force = false): Promise<void> => {
    if (focusState) return;
    const page = getActivePage();
    if (!page) {
      releaseCanvas(activeSourceCanvas);
      activeSourceCanvas = null;
      activeLoadedPageId = null;
      syncTopbarAndViews();
      return;
    }
    if (!force && activeLoadedPageId === page.id && activeSourceCanvas) {
      syncInspectorControls();
      syncOutputBadge();
      if (stepMode === 'crop') {
        fitCropFrame();
        renderQuadOverlay();
      } else {
        schedulePreviewRender();
      }
      return;
    }

    const seq = ++loadSeq;
    loadingOverlay.hidden = false;
    loadingText.textContent = `Loading ${page.name}…`;

    try {
      const srcBlob = await scannerStorage.readBlob(page.sourceKey, page.sourceMime);
      if (!srcBlob) {
        throw new Error(`Source image missing from OPFS for "${page.name}".`);
      }
      const hdr = await inspectImageHeader(
        new File([srcBlob], page.name, { type: page.sourceMime }),
      );
      const loaded = await loadScannerBlobCanvas(
        srcBlob,
        page.name,
        hdr.format,
        callbacks.workerPool,
        callbacks.getConversionOptions(),
        page.rotation,
        3200,
      );
      if (seq !== loadSeq || focusState) {
        releaseCanvas(loaded);
        return;
      }
      releaseCanvas(activeSourceCanvas);
      activeSourceCanvas = loaded;
      activeSourceRev++;
      activeLoadedPageId = page.id;
      activeConfidence = page.edges.length > 0 ? Math.min(0.95, 0.45 + page.edges.length * 0.03) : 0;

      loadingOverlay.hidden = true;
      drawActiveSourceToCropCanvas();
      syncInspectorControls();
      syncOutputBadge();
      renderDeckList();

      if (stepMode === 'crop') {
        fitCropFrame();
        renderQuadOverlay();
      } else {
        schedulePreviewRender();
      }
    } catch (err) {
      if (seq !== loadSeq) return;
      loadingText.textContent = err instanceof Error ? err.message : 'Unable to load page.';
      callbacks.onToast(loadingText.textContent);
    }
  };

  // ---- OPFS Session Restoration ----
  const ensureSessionLoaded = async (): Promise<void> => {
    if (sessionLoaded) return;
    if (loadingSessionPromise) return loadingSessionPromise;

    loadingSessionPromise = (async () => {
      await scannerStorage.init();
      manifest = await scannerStorage.loadManifest();
      for (const page of manifest.pages) {
        const thumbBlob = await scannerStorage.readBlob(page.thumbKey, 'image/jpeg');
        if (thumbBlob) {
          thumbUrls.set(page.id, URL.createObjectURL(thumbBlob));
        }
      }
      sessionLoaded = true;
      renderDeckList();
      syncTopbarAndViews();
      if (!focusState && manifest.pages.length > 0) {
        await loadActiveSessionPage();
      }
    })();

    try {
      await loadingSessionPromise;
    } finally {
      loadingSessionPromise = null;
    }
  };

  // ---- Import Files / PDFs / Camera Captures into Session ----
  const addCanvasOrBlobPage = async (
    sourceBlob: Blob,
    name: string,
    detectedFormat: InputFormat,
    selectImmediately: boolean,
  ): Promise<ScannerPageRecord> => {
    const id = generatePageId();
    const sourceKey = `src-${id}`;
    const thumbKey = `thumb-${id}.jpg`;

    const loadedCanvas = await loadScannerBlobCanvas(
      sourceBlob,
      name,
      detectedFormat,
      callbacks.workerPool,
      callbacks.getConversionOptions(),
      0,
      3200,
    );

    let normalizedBlob: Blob = sourceBlob;
    let normalizedMime = sourceBlob.type || 'image/jpeg';
    // Store JPEG/PNG source normalized if input was HEIC/TIFF/JXL/SVG/PDF so OPFS reload is instant
    if (
      detectedFormat === 'heic' ||
      detectedFormat === 'tiff' ||
      detectedFormat === 'jxl' ||
      detectedFormat === 'ico' ||
      detectedFormat === 'svg' ||
      detectedFormat === 'pdf' ||
      !normalizedMime.startsWith('image/')
    ) {
      normalizedBlob = await new Promise<Blob>((resolve, reject) => {
        loadedCanvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Failed to stage scanned source.'))),
          'image/jpeg',
          0.93,
        );
      });
      normalizedMime = 'image/jpeg';
    }

    let quad: ScanQuad = cloneQuad(DEFAULT_INSET_QUAD);
    let edges: ScanEdgeSegment[] = [];
    let confidence = 0;
    try {
      const det = await scannerWorkerClient.detectQuadFromCanvas(loadedCanvas, 320);
      quad = det.quad;
      edges = det.edges;
      confidence = det.confidence;
    } catch (err) {
      console.error('[PixelForge Scanner] detectQuadFromCanvas failed:', err);
      callbacks.onToast(
        err instanceof Error
          ? `Edge detector error: ${err.message}`
          : 'Edge detector unavailable — using inset frame.',
      );
    }

    const settings = cloneSettings(DEFAULT_SCAN_SETTINGS);

    // Pre-render enhanced thumbnail immediately (Magic Color default)
    const tmpOut = document.createElement('canvas');
    let thumbBlob: Blob | null = null;
    try {
      await scannerGpuRenderer.renderToCanvas(
        tmpOut,
        loadedCanvas,
        Math.random(),
        quad,
        settings,
        300,
        false,
      );
      thumbBlob = await renderCanvasThumbnailBlob(tmpOut, 200);
    } catch {
      thumbBlob = await renderCanvasThumbnailBlob(loadedCanvas, 200);
    } finally {
      releaseCanvas(tmpOut);
    }

    await scannerStorage.saveBlob(sourceKey, normalizedBlob);
    if (thumbBlob) {
      await scannerStorage.saveBlob(thumbKey, thumbBlob);
      thumbUrls.set(id, URL.createObjectURL(thumbBlob));
    }

    const record: ScannerPageRecord = {
      id,
      name,
      sourceKey,
      sourceMime: normalizedMime,
      thumbKey,
      sourceWidth: loadedCanvas.width,
      sourceHeight: loadedCanvas.height,
      rotation: 0,
      quad,
      edges,
      settings,
      createdAt: Date.now(),
    };

    manifest.pages.push(record);
    if (selectImmediately || !manifest.activePageId) {
      manifest.activePageId = id;
      releaseCanvas(activeSourceCanvas);
      activeSourceCanvas = loadedCanvas;
      activeSourceRev++;
      activeLoadedPageId = id;
      activeConfidence = confidence;
    } else {
      releaseCanvas(loadedCanvas);
    }

    await scannerStorage.saveManifest(manifest);
    return record;
  };

  const importFilesToSession = async (rawFiles: File[]): Promise<void> => {
    if (rawFiles.length === 0 || isBusyImporting) return;
    await ensureSessionLoaded();

    isBusyImporting = true;
    let added = 0;
    try {
      for (const file of rawFiles) {
        if (file.size === 0 || file.name.startsWith('.')) continue;
        const hdr = await inspectImageHeader(file);

        if (hdr.format === 'pdf') {
          const info = await inspectPdfFile(file);
          const base = file.name.replace(/\.[^.]+$/, '') || 'document';
          for (const pageMeta of info.pages) {
            const raster = await rasterizePdfPage(
              file,
              pageMeta.pageNumber,
              callbacks.getConversionOptions().pdfDpi || 200,
              '#ffffff',
            );
            const c = document.createElement('canvas');
            c.width = raster.width;
            c.height = raster.height;
            try {
              const ctx = c.getContext('2d');
              if (ctx) {
                ctx.putImageData(
                  new ImageData(new Uint8ClampedArray(raster.rgba), raster.width, raster.height),
                  0,
                  0,
                );
                const pageBlob = await new Promise<Blob | null>((r) =>
                  c.toBlob((b) => r(b), 'image/jpeg', 0.92),
                );
                if (pageBlob) {
                  await addCanvasOrBlobPage(
                    pageBlob,
                    `${base}-p${pageMeta.pageNumber}.jpg`,
                    'jpeg',
                    added === 0,
                  );
                  added++;
                }
              }
            } finally {
              releaseCanvas(c);
            }
          }
          continue;
        }

        if (hdr.format === 'unknown' && !file.type.startsWith('image/')) continue;
        await addCanvasOrBlobPage(
          file,
          file.name || `scan-${Date.now()}.jpg`,
          hdr.format,
          added === 0,
        );
        added++;
      }

      if (added > 0) {
        // Exit focus mode if user deliberately drops files into the scanner session
        focusState = null;
        stepMode = 'crop';
        syncTopbarAndViews();
        renderDeckList();
        if (activeSourceCanvas) {
          loadingOverlay.hidden = true;
          drawActiveSourceToCropCanvas();
          syncInspectorControls();
          setStepMode('crop');
        } else {
          await loadActiveSessionPage(true);
        }
        callbacks.onToast(
          `Added ${added} ${added === 1 ? 'page' : 'pages'} to Scanner session (Magic Color auto-selected).`,
        );
      } else {
        callbacks.onToast('No supported image or PDF files found.');
      }
    } catch (err) {
      callbacks.onToast(err instanceof Error ? err.message : 'Failed to import scan page.');
    } finally {
      isBusyImporting = false;
    }
  };

  // ---- Dragging Corner & Midpoint Edge Handles ----
  const updateFromPointer = (clientX: number, clientY: number): void => {
    if (!activeDragKind || activeDragIndex < 0) return;
    const rect = canvasWrap.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const rawPt: ScanPoint = {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    };

    const current = getActiveQuad();
    const edges = getActiveEdges();

    if (activeDragKind === 'corner') {
      const snapped = snapCornerToEdges(rawPt, edges, 0.022);
      const candidate = cloneQuad(current);
      candidate[activeDragIndex] = snapped.point;
      if (isValidQuad(candidate)) {
        isSnappedNow = snapped.snapped;
        activeDragPoint = snapped.point;
        setActiveQuad(candidate);
        renderQuadOverlay();
        renderLoupe(activeDragPoint);
        syncOutputBadge();
      }
      return;
    }

    // Edge midpoint drag (parallel shift with magnetic edge snap)
    const moved = moveAndSnapEdgeMidpoint(current, activeDragIndex, rawPt, edges, 0.02);
    isSnappedNow = moved.snapped;
    const a = moved.quad[activeDragIndex];
    const b = moved.quad[(activeDragIndex + 1) % 4];
    activeDragPoint = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
    if (moved.quad !== current) {
      setActiveQuad(moved.quad);
      renderQuadOverlay();
      syncOutputBadge();
    }
    renderLoupe(activeDragPoint);
  };

  const onHandlePointerDown = (e: PointerEvent): void => {
    const el = e.currentTarget as HTMLButtonElement | null;
    if (!el || !activeSourceCanvas) return;
    const isCorner = el.dataset.corner !== undefined;
    const idx = Number(isCorner ? el.dataset.corner : el.dataset.edge);
    if (Number.isNaN(idx) || idx < 0 || idx > 3) return;

    e.preventDefault();
    e.stopPropagation();
    activePointerId = e.pointerId;
    activeDragKind = isCorner ? 'corner' : 'edge';
    activeDragIndex = idx;
    el.classList.add('is-dragging');
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // Ignore unsupported environments
    }
    updateFromPointer(e.clientX, e.clientY);
  };

  const onHandlePointerMove = (e: PointerEvent): void => {
    if (activePointerId !== e.pointerId || !activeDragKind) return;
    e.preventDefault();
    updateFromPointer(e.clientX, e.clientY);
  };

  const onHandlePointerUp = (e: PointerEvent): void => {
    if (activePointerId !== e.pointerId) return;
    const targetList = activeDragKind === 'corner' ? cornerHandles : edgeHandles;
    targetList[activeDragIndex]?.classList.remove('is-dragging');
    try {
      targetList[activeDragIndex]?.releasePointerCapture(e.pointerId);
    } catch {
      // Already released
    }
    activePointerId = null;
    activeDragKind = null;
    activeDragIndex = -1;
    activeDragPoint = null;
    isSnappedNow = false;
    renderLoupe(null);
    renderQuadOverlay();
  };

  const onCornerKeyDown = (e: KeyboardEvent): void => {
    const el = e.currentTarget as HTMLButtonElement | null;
    if (!el || !activeSourceCanvas) return;
    const idx = Number(el.dataset.corner);
    if (Number.isNaN(idx) || idx < 0 || idx > 3) return;

    const step = e.shiftKey ? 0.02 : 0.005;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;

    e.preventDefault();
    e.stopPropagation();
    const candidate = cloneQuad(getActiveQuad());
    candidate[idx] = {
      x: Math.max(0, Math.min(1, candidate[idx].x + dx)),
      y: Math.max(0, Math.min(1, candidate[idx].y + dy)),
    };
    if (isValidQuad(candidate)) {
      setActiveQuad(candidate);
      renderQuadOverlay();
      syncOutputBadge();
    }
  };

  // ---- Live Camera Viewfinder & Auto-Shutter ----
  const RING_CIRCUMFERENCE = 2 * Math.PI * 38;
  shutterRingFg.style.strokeDasharray = `${RING_CIRCUMFERENCE.toFixed(1)}`;
  shutterRingFg.style.strokeDashoffset = `${RING_CIRCUMFERENCE.toFixed(1)}`;

  const setShutterRingProgress = (frac: number): void => {
    const clamped = Math.max(0, Math.min(1, frac));
    shutterRingFg.style.strokeDashoffset = `${(RING_CIRCUMFERENCE * (1 - clamped)).toFixed(1)}`;
  };

  const stopCameraStream = (): void => {
    if (camTrackingTimer !== null) {
      window.clearTimeout(camTrackingTimer);
      camTrackingTimer = null;
    }
    camDetectInFlight = false;
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
    camVideo.srcObject = null;
    camSmoothedQuad = null;
    camLastQuad = null;
    camSteadyStartMs = 0;
    camPoly.setAttribute('points', '');
    camBrackets.setAttribute('d', '');
    setShutterRingProgress(0);
  };

  const closeCamera = async (): Promise<void> => {
    stopCameraStream();
    cameraOpen = false;
    cameraErrorText = null;
    syncTopbarAndViews();
    if (manifest.pages.length > 0 && !focusState) {
      await loadActiveSessionPage(true);
    }
  };

  const captureCameraFrame = async (): Promise<void> => {
    if (!cameraStream || camVideo.videoWidth < 32 || camVideo.videoHeight < 32) return;
    callbacks.onHaptic(18);
    const snap = document.createElement('canvas');
    snap.width = camVideo.videoWidth;
    snap.height = camVideo.videoHeight;
    try {
      const ctx = snap.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(camVideo, 0, 0, snap.width, snap.height);
      const blob = await new Promise<Blob | null>((r) =>
        snap.toBlob((b) => r(b), 'image/jpeg', 0.93),
      );
      if (!blob) return;

      const num = manifest.pages.length + 1;
      await addCanvasOrBlobPage(blob, `camera-scan-${num}.jpg`, 'jpeg', cameraMode === 'single');
      cameraBatchCount++;
      camDoneBtn.hidden = cameraBatchCount === 0;
      camDoneBtn.textContent = `Done (${cameraBatchCount}) →`;
      renderDeckList();

      if (cameraMode === 'single') {
        await closeCamera();
        stepMode = 'crop';
        setStepMode('crop');
        callbacks.onToast('Page captured — verify corners or enhance.');
      } else {
        camCooldownUntilMs = performance.now() + AUTO_SHUTTER_COOLDOWN_MS;
        camSteadyStartMs = 0;
        setShutterRingProgress(0);
        callbacks.onToast(`Captured page ${num} (${cameraBatchCount} in batch).`);
      }
    } catch (err) {
      callbacks.onToast(err instanceof Error ? err.message : 'Camera capture failed.');
    } finally {
      releaseCanvas(snap);
    }
  };

  const scheduleCamTrackTick = (): void => {
    if (!cameraOpen || !cameraStream) return;
    camTrackingTimer = window.setTimeout(() => {
      camTrackingTimer = null;
      if (!cameraOpen || !cameraStream) return;
      if (camDetectInFlight || camVideo.readyState < 2 || camVideo.videoWidth < 32) {
        scheduleCamTrackTick();
        return;
      }

      camDetectInFlight = true;
      void scannerWorkerClient
        .detectQuadFromCanvas(camVideo, 280)
        .then((res) => {
          if (!cameraOpen || !cameraStream) return;
          const now = performance.now();
          if (res.confidence >= 0.34) {
            camSmoothedQuad = camSmoothedQuad
              ? smoothQuad(camSmoothedQuad, res.quad, 0.35)
              : cloneQuad(res.quad);
            camPoly.setAttribute('points', svgPoints(camSmoothedQuad));
            camBrackets.setAttribute('d', svgCornerBrackets(camSmoothedQuad));

            if (now < camCooldownUntilMs) {
              camStatusEl.textContent = 'Page captured — aim at next page…';
              camSteadyStartMs = 0;
              setShutterRingProgress(0);
            } else if (camLastQuad && maxCornerDelta(camLastQuad, camSmoothedQuad) < 0.035) {
              if (camSteadyStartMs === 0) camSteadyStartMs = now;
              const elapsed = now - camSteadyStartMs;
              const progress = Math.min(1, elapsed / AUTO_SHUTTER_HOLD_MS);
              if (autoShutterEnabled) {
                camStatusEl.textContent =
                  progress >= 1 ? 'Locked! Capturing…' : 'Hold steady… locking';
                setShutterRingProgress(progress);
                if (elapsed >= AUTO_SHUTTER_HOLD_MS) {
                  camSteadyStartMs = 0;
                  void captureCameraFrame();
                }
              } else {
                camStatusEl.textContent = 'Document locked — tap shutter';
                setShutterRingProgress(0);
              }
            } else {
              camSteadyStartMs = 0;
              camStatusEl.textContent = 'Document detected — hold steady';
              setShutterRingProgress(0);
            }
            camLastQuad = cloneQuad(camSmoothedQuad);
          } else {
            camSmoothedQuad = null;
            camLastQuad = null;
            camSteadyStartMs = 0;
            camPoly.setAttribute('points', '');
            camBrackets.setAttribute('d', '');
            camStatusEl.textContent = 'Searching for document borders…';
            setShutterRingProgress(0);
          }
        })
        .catch(() => {
          // Skip transient frame failure
        })
        .finally(() => {
          camDetectInFlight = false;
          scheduleCamTrackTick();
        });
    }, 110);
  };

  const openCamera = async (): Promise<void> => {
    stopCameraStream();
    cameraOpen = true;
    cameraBatchCount = 0;
    cameraErrorText = null;
    camDoneBtn.hidden = true;
    camFallbackEl.hidden = true;
    camStatusEl.hidden = false;
    camStatusEl.textContent = 'Requesting camera access…';
    syncTopbarAndViews();

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      cameraErrorText =
        'Live Camera API is unavailable in this browser context. You can capture with the device file picker or test with a skewed document sample.';
      camStatusEl.hidden = true;
      camFallbackMsgEl.textContent = cameraErrorText;
      camFallbackEl.hidden = false;
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: cameraFacing },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      if (!cameraOpen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      cameraStream = stream;
      camVideo.srcObject = stream;
      await camVideo.play().catch(() => {});

      if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          cameraDevicesCount = devices.filter((d) => d.kind === 'videoinput').length;
          camFlipBtn.hidden = cameraDevicesCount < 2;
        } catch {
          camFlipBtn.hidden = true;
        }
      }

      camStatusEl.textContent = 'Searching for document borders…';
      scheduleCamTrackTick();
    } catch {
      cameraErrorText =
        'Camera permission was denied or no camera device was found. Use the file picker or load a sample document instead.';
      camStatusEl.hidden = true;
      camFallbackMsgEl.textContent = cameraErrorText;
      camFallbackEl.hidden = false;
    }
  };

  // ---- Batch Export Rendering (PDF / ZIP / Share / Send to Queue / Book Studio) ----
  const renderAllSessionPages = async (
    maxEdge: number,
    jpegQuality: number,
    mode: 'pdf' | 'zip' | 'files',
  ): Promise<{
    pdfPages: PdfImagePage[];
    files: File[];
    zipEntries: { name: string; bytes: Uint8Array }[];
  }> => {
    const pdfPages: PdfImagePage[] = [];
    const files: File[] = [];
    const zipEntries: { name: string; bytes: Uint8Array }[] = [];
    const stemBase = sanitizeFileStem(manifest.docName);
    const pad = String(manifest.pages.length).length;

    const workCanvas = document.createElement('canvas');
    try {
      for (let i = 0; i < manifest.pages.length; i++) {
        const page = manifest.pages[i];
        busyExportText = `Rendering ${i + 1}/${manifest.pages.length}…`;
        syncTopbarAndViews();

        let srcCanvas: HTMLCanvasElement | null = null;
        let ownsSrc = false;
        if (activeLoadedPageId === page.id && activeSourceCanvas) {
          srcCanvas = activeSourceCanvas;
        } else {
          const blob = await scannerStorage.readBlob(page.sourceKey, page.sourceMime);
          if (!blob) throw new Error(`Missing source file for page ${i + 1}.`);
          const hdr = await inspectImageHeader(
            new File([blob], page.name, { type: page.sourceMime }),
          );
          srcCanvas = await loadScannerBlobCanvas(
            blob,
            page.name,
            hdr.format,
            callbacks.workerPool,
            callbacks.getConversionOptions(),
            page.rotation,
            3200,
          );
          ownsSrc = true;
        }

        try {
          const { width, height } = await scannerGpuRenderer.renderToCanvas(
            workCanvas,
            srcCanvas,
            ownsSrc ? Math.random() : activeSourceRev,
            page.quad,
            page.settings,
            maxEdge,
            false,
          );

          const pageNum = String(i + 1).padStart(pad, '0');
          if (mode === 'pdf') {
            if (page.settings.filter === 'bw' && manifest.exportQuality === 'max') {
              const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
              const data = ctx?.getImageData(0, 0, width, height).data;
              if (data) {
                pdfPages.push({
                  encoding: 'flate-rgb',
                  rgbBytes: rgbaToRgbBytes(data, [255, 255, 255]),
                  width,
                  height,
                });
              }
            } else {
              const jpg = await new Promise<Blob>((resolve, reject) =>
                workCanvas.toBlob(
                  (b) => (b ? resolve(b) : reject(new Error('PDF JPEG encode failed.'))),
                  'image/jpeg',
                  jpegQuality,
                ),
              );
              pdfPages.push({
                encoding: 'jpeg',
                bytes: new Uint8Array(await jpg.arrayBuffer()),
                width,
                height,
              });
            }
          } else {
            const { blob, mime, ext } = await exportScannedCanvasToBlob(
              workCanvas,
              page.settings.filter,
              jpegQuality,
            );
            const fname = `${stemBase}-p${pageNum}.${ext}`;
            files.push(new File([blob], fname, { type: mime }));
            if (mode === 'zip') {
              zipEntries.push({
                name: fname,
                bytes: new Uint8Array(await blob.arrayBuffer()),
              });
            }
          }
        } finally {
          if (ownsSrc) releaseCanvas(srcCanvas);
        }
      }
    } finally {
      releaseCanvas(workCanvas);
    }

    return { pdfPages, files, zipEntries };
  };

  const runExportAction = async (
    kind: 'pdf' | 'zip' | 'share' | 'queue' | 'book',
  ): Promise<void> => {
    if (isBusyExporting || manifest.pages.length === 0) return;
    isBusyExporting = true;
    busyExportText = 'Preparing export…';
    syncTopbarAndViews();

    try {
      const maxEdge = SCAN_QUALITY_MAX_EDGE[manifest.exportQuality];
      const jpegQ = SCAN_QUALITY_JPEG[manifest.exportQuality];
      const stem = sanitizeFileStem(manifest.docName);

      if (kind === 'pdf' || kind === 'share') {
        const { pdfPages } = await renderAllSessionPages(maxEdge, jpegQ, 'pdf');
        busyExportText = 'Building PDF…';
        syncTopbarAndViews();
        const pdfBuf = encodeMultiPagePdf(pdfPages, manifest.exportPageSize);
        const pdfBlob = new Blob([pdfBuf], { type: 'application/pdf' });
        const pdfName = `${stem}.pdf`;

        if (kind === 'share' && callbacks.supportsFileShare) {
          const shareFile = new File([pdfBlob], pdfName, { type: 'application/pdf' });
          await navigator.share({ files: [shareFile], title: manifest.docName });
        } else {
          triggerDownload(pdfBlob, pdfName);
          callbacks.onToast(`Exported ${pdfName} (${pdfPages.length} pages).`);
        }
        return;
      }

      const { files, zipEntries } = await renderAllSessionPages(
        maxEdge,
        jpegQ,
        kind === 'zip' ? 'zip' : 'files',
      );

      if (kind === 'zip') {
        busyExportText = 'Creating ZIP…';
        syncTopbarAndViews();
        const zipBlob = await createZipFromEntries(zipEntries);
        triggerDownload(zipBlob, `${stem}.zip`);
        callbacks.onToast(`Downloaded ${stem}.zip (${zipEntries.length} images).`);
      } else if (kind === 'queue') {
        exportDrawerOpen = false;
        await callbacks.onSendToQueue(files);
      } else if (kind === 'book') {
        exportDrawerOpen = false;
        await callbacks.onOpenInBookStudio(files);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      console.error(`[PixelForge Scanner] Export action "${kind}" failed:`, err);
      callbacks.onToast(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      isBusyExporting = false;
      busyExportText = '';
      syncTopbarAndViews();
    }
  };

  // ---- Wire Events ----
  container.querySelector('#scanner-back-converter-btn')?.addEventListener('click', () => {
    stopCameraStream();
    cameraOpen = false;
    callbacks.onBackToConverter();
  });

  const handleDocNameInput = (value: string): void => {
    manifest.docName = value;
    if (docNameInput.value !== value) docNameInput.value = value;
    if (exportDocNameInput.value !== value) exportDocNameInput.value = value;
    scheduleManifestSave();
  };
  docNameInput.addEventListener('input', () => handleDocNameInput(docNameInput.value));
  exportDocNameInput.addEventListener('input', () => handleDocNameInput(exportDocNameInput.value));

  const triggerImportPicker = (): void => fileInput.click();
  container.querySelector('#scanner-import-btn')?.addEventListener('click', triggerImportPicker);
  container.querySelector('#scanner-hub-import-btn')?.addEventListener('click', triggerImportPicker);
  container.querySelector('#scanner-deck-add-btn')?.addEventListener('click', triggerImportPicker);

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      const picked = Array.from(fileInput.files);
      fileInput.value = '';
      void importFilesToSession(picked);
    }
  });

  camFallbackInput.addEventListener('change', () => {
    if (camFallbackInput.files && camFallbackInput.files.length > 0) {
      const picked = Array.from(camFallbackInput.files);
      camFallbackInput.value = '';
      void closeCamera().then(() => importFilesToSession(picked));
    }
  });

  const triggerLoadSample = async (variant?: 1 | 2): Promise<void> => {
    try {
      const v: 1 | 2 = variant ?? (sampleCounter % 2 === 0 ? 1 : 2);
      sampleCounter++;
      const sampleFile = await generateDocumentScanSample(v);
      if (cameraOpen) await closeCamera();
      await importFilesToSession([sampleFile]);
    } catch (err) {
      callbacks.onToast(err instanceof Error ? err.message : 'Failed to generate document sample.');
    }
  };

  container.querySelector('#scanner-sample-btn')?.addEventListener('click', () => {
    void triggerLoadSample();
  });
  container.querySelector('#scanner-hub-sample-btn')?.addEventListener('click', () => {
    void triggerLoadSample(1);
  });
  container.querySelector('#scanner-deck-sample2-btn')?.addEventListener('click', () => {
    void triggerLoadSample(2);
  });

  container.querySelector('#scanner-open-camera-btn')?.addEventListener('click', () => {
    void openCamera();
  });
  container.querySelector('#scanner-hub-camera-btn')?.addEventListener('click', () => {
    void openCamera();
  });

  clearSessionBtn.addEventListener('click', () => {
    if (isBusyExporting) return;
    stopCameraStream();
    for (const url of thumbUrls.values()) {
      URL.revokeObjectURL(url);
    }
    thumbUrls.clear();
    releaseCanvas(activeSourceCanvas);
    activeSourceCanvas = null;
    activeLoadedPageId = null;
    activeConfidence = 0;
    exportDrawerOpen = false;
    manifest = createEmptyManifest();
    void scannerStorage.clearSession().then(() => scannerStorage.saveManifest(manifest));
    renderDeckList();
    syncTopbarAndViews();
    callbacks.onToast('Started a new empty document session.');
  });

  exportToggleBtn.addEventListener('click', () => {
    exportDrawerOpen = !exportDrawerOpen;
    syncTopbarAndViews();
  });

  exportSizeChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const sz = chip.dataset.exportSize;
      if (sz === 'a4' || sz === 'letter' || sz === 'fit') {
        manifest.exportPageSize = sz;
        scheduleManifestSave();
        syncTopbarAndViews();
      }
    });
  });

  exportQualityChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const q = chip.dataset.exportQuality;
      if (q === 'compact' || q === 'print' || q === 'max') {
        manifest.exportQuality = q;
        scheduleManifestSave();
        syncTopbarAndViews();
        syncOutputBadge();
      }
    });
  });

  exportPdfBtn.addEventListener('click', () => void runExportAction('pdf'));
  exportZipBtn.addEventListener('click', () => void runExportAction('zip'));
  sharePdfBtn.addEventListener('click', () => void runExportAction('share'));
  sendQueueBtn.addEventListener('click', () => void runExportAction('queue'));
  openBookBtn.addEventListener('click', () => void runExportAction('book'));

  // Focus mode Cancel / Save Back to Queue
  container.querySelector('#scanner-focus-cancel-btn')?.addEventListener('click', () => {
    if (focusState) {
      releaseCanvas(focusState.sourceCanvas);
      focusState = null;
    }
    activeSourceCanvas = null;
    activeLoadedPageId = null;
    callbacks.onBackToConverter();
  });

  container.querySelector('#scanner-focus-save-btn')?.addEventListener('click', () => {
    if (!focusState || !activeSourceCanvas) return;
    const currentFocus = focusState;
    const outCanvas = document.createElement('canvas');
    const saveBtn = container.querySelector<HTMLButtonElement>('#scanner-focus-save-btn');
    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
    }
    void (async () => {
      try {
        const { width, height } = await scannerGpuRenderer.renderToCanvas(
          outCanvas,
          currentFocus.sourceCanvas,
          currentFocus.sourceRev,
          currentFocus.quad,
          currentFocus.settings,
          EXPORT_MAX_EDGE_FOCUS,
          false,
        );
        const file = await exportScannedCanvasToFile(
          outCanvas,
          currentFocus.item.name,
          currentFocus.settings.filter,
          0.92,
        );
        const cb = currentFocus.onSaveBack;
        releaseCanvas(currentFocus.sourceCanvas);
        focusState = null;
        activeSourceCanvas = null;
        activeLoadedPageId = null;
        cb({ file, width, height, filter: currentFocus.settings.filter });
      } catch (err) {
        callbacks.onToast(err instanceof Error ? err.message : 'Failed to save scanned item.');
      } finally {
        releaseCanvas(outCanvas);
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save Back to Queue';
        }
      }
    })();
  });

  // Camera HUD listeners
  container.querySelector('#scanner-cam-close-btn')?.addEventListener('click', () => void closeCamera());
  container.querySelector('#scanner-cam-fallback-close-btn')?.addEventListener('click', () => void closeCamera());
  container.querySelector('#scanner-cam-fallback-file-btn')?.addEventListener('click', () => camFallbackInput.click());
  container.querySelector('#scanner-cam-upload-btn')?.addEventListener('click', () => camFallbackInput.click());
  container.querySelector('#scanner-cam-fallback-sample-btn')?.addEventListener('click', () => void triggerLoadSample(1));
  camDoneBtn.addEventListener('click', () => void closeCamera());
  container.querySelector('#scanner-cam-shutter-btn')?.addEventListener('click', () => void captureCameraFrame());

  camModeSingleBtn.addEventListener('click', () => {
    cameraMode = 'single';
    camModeSingleBtn.classList.add('active');
    camModeBatchBtn.classList.remove('active');
  });
  camModeBatchBtn.addEventListener('click', () => {
    cameraMode = 'batch';
    camModeBatchBtn.classList.add('active');
    camModeSingleBtn.classList.remove('active');
  });
  camAutoShutterBtn.addEventListener('click', () => {
    autoShutterEnabled = !autoShutterEnabled;
    camAutoShutterBtn.classList.toggle('active', autoShutterEnabled);
    camAutoShutterBtn.setAttribute('aria-pressed', String(autoShutterEnabled));
    camAutoShutterBtn.textContent = `Auto-Shutter: ${autoShutterEnabled ? 'ON' : 'OFF'}`;
    if (!autoShutterEnabled) {
      camSteadyStartMs = 0;
      setShutterRingProgress(0);
    }
  });
  camFlipBtn.addEventListener('click', () => {
    cameraFacing = cameraFacing === 'environment' ? 'user' : 'environment';
    void openCamera();
  });

  // Deck rail delegated clicks
  deckListEl.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-deck-action]');
    const itemEl = btn?.closest<HTMLElement>('.scanner-deck-item');
    const id = itemEl?.dataset.pageId;
    if (!btn || !id) return;
    const idx = manifest.pages.findIndex((p) => p.id === id);
    if (idx === -1) return;
    const action = btn.dataset.deckAction;

    if (action === 'select') {
      manifest.activePageId = id;
      scheduleManifestSave();
      void loadActiveSessionPage();
    } else if (action === 'up' && idx > 0) {
      const [moved] = manifest.pages.splice(idx, 1);
      manifest.pages.splice(idx - 1, 0, moved);
      scheduleManifestSave();
      renderDeckList();
    } else if (action === 'down' && idx < manifest.pages.length - 1) {
      const [moved] = manifest.pages.splice(idx, 1);
      manifest.pages.splice(idx + 1, 0, moved);
      scheduleManifestSave();
      renderDeckList();
    } else if (action === 'delete') {
      const [removed] = manifest.pages.splice(idx, 1);
      const url = thumbUrls.get(removed.id);
      if (url) URL.revokeObjectURL(url);
      thumbUrls.delete(removed.id);
      void scannerStorage.removeBlob(removed.sourceKey);
      void scannerStorage.removeBlob(removed.thumbKey);
      if (manifest.activePageId === removed.id) {
        manifest.activePageId = manifest.pages[Math.min(idx, manifest.pages.length - 1)]?.id ?? null;
      }
      scheduleManifestSave();
      renderDeckList();
      syncTopbarAndViews();
      void loadActiveSessionPage(true);
    }
  });

  // Stage step tabs & Hold to Compare
  stepCropBtn.addEventListener('click', () => setStepMode('crop'));
  stepEnhanceBtn.addEventListener('click', () => setStepMode('enhance'));

  const setCompare = (on: boolean): void => {
    if (compareOriginal === on || stepMode !== 'enhance') return;
    compareOriginal = on;
    holdCompareBtn.classList.toggle('is-active', on);
    schedulePreviewRender();
  };
  holdCompareBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    setCompare(true);
  });
  holdCompareBtn.addEventListener('pointerup', () => setCompare(false));
  holdCompareBtn.addEventListener('pointerleave', () => setCompare(false));
  holdCompareBtn.addEventListener('pointercancel', () => setCompare(false));
  holdCompareBtn.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      setCompare(true);
    }
  });
  holdCompareBtn.addEventListener('keyup', (e) => {
    if (e.key === ' ' || e.key === 'Enter') setCompare(false);
  });

  // Handle pointer & keyboard listeners
  cornerHandles.forEach((h) => {
    h.addEventListener('pointerdown', onHandlePointerDown);
    h.addEventListener('pointermove', onHandlePointerMove);
    h.addEventListener('pointerup', onHandlePointerUp);
    h.addEventListener('pointercancel', onHandlePointerUp);
    h.addEventListener('keydown', onCornerKeyDown);
  });
  edgeHandles.forEach((h) => {
    h.addEventListener('pointerdown', onHandlePointerDown);
    h.addEventListener('pointermove', onHandlePointerMove);
    h.addEventListener('pointerup', onHandlePointerUp);
    h.addEventListener('pointercancel', onHandlePointerUp);
  });

  // Inspector geometry buttons
  container.querySelector('#scanner-auto-detect-btn')?.addEventListener('click', () => {
    if (!activeSourceCanvas) return;
    void scannerWorkerClient
      .detectQuadFromCanvas(activeSourceCanvas, 320)
      .then((res) => {
        activeConfidence = res.confidence;
        if (focusState) {
          focusState.quad = res.quad;
          focusState.edges = res.edges;
          focusState.confidence = res.confidence;
        } else {
          const page = getActivePage();
          if (page) {
            page.quad = res.quad;
            page.edges = res.edges;
            scheduleManifestSave();
            scheduleActiveThumbRefresh();
          }
        }
        syncInspectorControls();
        syncOutputBadge();
        if (stepMode === 'crop') renderQuadOverlay();
        else schedulePreviewRender();
        callbacks.onToast(
          res.confidence > 0
            ? `Detected document borders (${Math.round(res.confidence * 100)}% confidence).`
            : 'No sharp outer border detected — applied clean inset frame.',
        );
      })
      .catch((err) => {
        console.error('[PixelForge Scanner] Auto-Detect failed:', err);
        callbacks.onToast(
          err instanceof Error ? `Auto-Detect failed: ${err.message}` : 'Auto-Detect failed.',
        );
      });
  });

  container.querySelector('#scanner-full-frame-btn')?.addEventListener('click', () => {
    if (!activeSourceCanvas) return;
    setActiveQuad(FULL_FRAME_QUAD);
    if (stepMode === 'crop') renderQuadOverlay();
    else schedulePreviewRender();
    syncOutputBadge();
  });

  container.querySelector('#scanner-rotate-btn')?.addEventListener('click', () => {
    if (!activeSourceCanvas) return;
    const rotated = rotateCanvas90(activeSourceCanvas);
    if (focusState) {
      releaseCanvas(focusState.sourceCanvas);
      focusState.sourceCanvas = rotated;
      focusState.sourceRev++;
      focusState.quad = rotateQuad90CW(focusState.quad);
      focusState.edges = [];
      activeSourceCanvas = rotated;
      activeSourceRev = focusState.sourceRev;
    } else {
      const page = getActivePage();
      releaseCanvas(activeSourceCanvas);
      activeSourceCanvas = rotated;
      activeSourceRev++;
      if (page) {
        page.rotation = ((page.rotation + 90) % 360) as RotationDegrees;
        page.sourceWidth = rotated.width;
        page.sourceHeight = rotated.height;
        page.quad = rotateQuad90CW(page.quad);
        page.edges = [];
        scheduleManifestSave();
        scheduleActiveThumbRefresh();
      }
    }
    drawActiveSourceToCropCanvas();
    if (stepMode === 'crop') {
      fitCropFrame();
      renderQuadOverlay();
    } else {
      schedulePreviewRender();
    }
    syncOutputBadge();
  });

  // Aspect Ratio chips
  aspectChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const preset = chip.dataset.aspect as ScanAspectPreset;
      const s = getActiveSettings();
      s.aspectPreset = preset;
      syncInspectorControls();
      syncOutputBadge();
      scheduleManifestSave();
      scheduleActiveThumbRefresh();
      if (stepMode === 'enhance') schedulePreviewRender();
      else setStepMode('enhance');
    });
  });

  // 6 Filter buttons
  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = btn.dataset.filter as ScanFilterMode;
      const s = getActiveSettings();
      s.filter = f;
      syncInspectorControls();
      syncOutputBadge();
      scheduleManifestSave();
      scheduleActiveThumbRefresh();
      if (stepMode !== 'enhance') setStepMode('enhance');
      else schedulePreviewRender();
    });
  });

  // Tone sliders
  const bindSlider = (
    input: HTMLInputElement,
    valEl: HTMLElement,
    field: 'contrast' | 'brightness' | 'sharpen',
    signed: boolean,
  ): void => {
    input.addEventListener('input', () => {
      const val = Number(input.value) || 0;
      getActiveSettings()[field] = val;
      valEl.textContent = signed ? formatSigned(val) : String(val);
      scheduleManifestSave();
      scheduleActiveThumbRefresh();
      if (stepMode !== 'enhance') setStepMode('enhance');
      else schedulePreviewRender();
    });
  };
  bindSlider(contrastSlider, contrastValEl, 'contrast', true);
  bindSlider(brightnessSlider, brightnessValEl, 'brightness', true);
  bindSlider(sharpenSlider, sharpenValEl, 'sharpen', false);

  container.querySelector('#scanner-reset-tone-btn')?.addEventListener('click', () => {
    const s = getActiveSettings();
    s.contrast = 0;
    s.brightness = 0;
    s.sharpen = 35;
    syncInspectorControls();
    scheduleManifestSave();
    scheduleActiveThumbRefresh();
    if (stepMode === 'enhance') schedulePreviewRender();
  });

  // Apply Filter & Tone to All Pages
  applyAllBtn.addEventListener('click', () => {
    if (focusState || manifest.pages.length < 2) return;
    const template = cloneSettings(getActiveSettings());
    for (const p of manifest.pages) {
      p.settings = cloneSettings(template);
    }
    scheduleManifestSave();
    renderDeckList();
    callbacks.onToast(
      `Applied ${SCAN_FILTER_META[template.filter].label} & tone adjustments to all ${manifest.pages.length} pages.`,
    );
    void Promise.all(manifest.pages.map((p) => refreshThumbForPage(p))).then(() => {
      renderDeckList();
    });
  });

  // ResizeObserver for crisp 1:1 crop frame tracking
  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (isVisible && !cameraOpen && stepMode === 'crop' && activeSourceCanvas) {
            fitCropFrame();
            renderQuadOverlay();
          }
        })
      : null;
  resizeObserver?.observe(cropStage);

  window.addEventListener('resize', () => {
    if (isVisible && !cameraOpen && stepMode === 'crop' && activeSourceCanvas) {
      fitCropFrame();
      renderQuadOverlay();
    }
  });

  // Local drop onto Scanner Hub
  hubEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    hubEl.classList.add('drag-active');
  });
  hubEl.addEventListener('dragleave', () => hubEl.classList.remove('drag-active'));
  hubEl.addEventListener('drop', (e) => {
    e.preventDefault();
    hubEl.classList.remove('drag-active');
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) void importFilesToSession(files);
  });

  syncTopbarAndViews();

  return {
    onShow() {
      isVisible = true;
      void ensureSessionLoaded().then(() => {
        if (!isVisible) return;
        syncTopbarAndViews();
        if (focusState) {
          activeSourceCanvas = focusState.sourceCanvas;
          activeSourceRev = focusState.sourceRev;
          activeConfidence = focusState.confidence;
          drawActiveSourceToCropCanvas();
          syncInspectorControls();
          setStepMode(stepMode);
        } else if (manifest.pages.length > 0 && !cameraOpen) {
          void loadActiveSessionPage();
        }
      });
    },
    onHide() {
      isVisible = false;
      stopCameraStream();
      cameraOpen = false;
      void scannerStorage.flush();
    },
    importFilesToSession,
    async openQueueItemFocus(item, onSaveBack) {
      await ensureSessionLoaded();
      stopCameraStream();
      cameraOpen = false;

      if (focusState) {
        releaseCanvas(focusState.sourceCanvas);
        focusState = null;
      }

      loadingOverlay.hidden = false;
      loadingText.textContent = `Loading ${item.name}…`;
      try {
        const loaded = await loadScannerSourceCanvas(
          item,
          callbacks.workerPool,
          callbacks.getConversionOptions(),
          EXPORT_MAX_EDGE_FOCUS,
        );
        let detQuad = cloneQuad(DEFAULT_INSET_QUAD);
        let detEdges: ScanEdgeSegment[] = [];
        let detConf = 0;
        try {
          const det = await scannerWorkerClient.detectQuadFromCanvas(loaded, 320);
          detQuad = det.quad;
          detEdges = det.edges;
          detConf = det.confidence;
        } catch {
          // Keep inset fallback
        }

        focusState = {
          item,
          onSaveBack,
          sourceCanvas: loaded,
          sourceRev: activeSourceRev + 1,
          quad: detQuad,
          edges: detEdges,
          confidence: detConf,
          settings: cloneSettings(DEFAULT_SCAN_SETTINGS),
        };
        activeSourceCanvas = loaded;
        activeSourceRev = focusState.sourceRev;
        activeConfidence = detConf;
        stepMode = 'crop';

        loadingOverlay.hidden = true;
        syncTopbarAndViews();
        drawActiveSourceToCropCanvas();
        syncInspectorControls();
        setStepMode('crop');
      } catch (err) {
        loadingOverlay.hidden = true;
        callbacks.onToast(err instanceof Error ? err.message : 'Unable to open item in scanner.');
        callbacks.onBackToConverter();
      }
    },
  };
}
