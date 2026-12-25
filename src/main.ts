import './styles/main.css';
import { registerSW } from 'virtual:pwa-register';
import { inspectExifMetadata } from './engine/exif';
import { formatBytes, inspectImageHeader } from './engine/formatDetect';
import { createPdfPageThumbnail, inspectPdfFile } from './engine/pdfRasterizer';
import { generateSampleImage } from './engine/sampleGenerator';
import { outputStorage } from './engine/storage';
import { ConversionWorkerPool, type PoolTelemetry } from './engine/workerPool';
import { createStreamingZip } from './engine/zipExporter';
import {
  FORMAT_SPECS,
  type ConversionOptions,
  type EngineSettings,
  type FileItem,
  type FitStrategy,
  type OutputFormat,
  type PdfPageSize,
  type ResizeMode,
  type RotationDegrees,
} from './types/converter';
import { SCAN_FILTER_META } from './engine/scannerMath';
import { openBookModal } from './ui/bookModal';
import { openCompareModal } from './ui/compareModal';
import { mountGuideView, type GuideTab, type GuideViewController } from './ui/guideView';
import { isAppInstalledStandalone, openInstallModal } from './ui/installModal';
import { mountScannerView, type ScannerViewController } from './ui/scannerView';
import { createSafeThumbnail, createThumbnailFromBlob } from './ui/thumbnails';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

const CORE_FORMATS: OutputFormat[] = ['webp', 'avif', 'jpeg', 'png'];
const EXTENDED_FORMATS: OutputFormat[] = ['jxl', 'tiff', 'gif', 'bmp', 'ico', 'svg', 'pdf'];
const ICO_SIZE_OPTIONS = [16, 32, 48, 64, 128, 256];

interface PhonePreset {
  id: string;
  domId: string;
  label: string;
  meta: string;
  patch: Partial<ConversionOptions>;
  matches: (opts: ConversionOptions) => boolean;
}

const PHONE_PRESETS: PhonePreset[] = [
  {
    id: 'share-jpg',
    domId: 'preset-share-jpg',
    label: 'Phone Share (JPG)',
    meta: '2048px · Q85 · Clean',
    patch: {
      format: 'jpeg',
      quality: 85,
      useMozJpeg: true,
      resizeMode: 'fit',
      maxWidth: 2048,
      maxHeight: 2048,
      stripMetadata: true,
      lossless: false,
    },
    matches: (o) =>
      o.format === 'jpeg' &&
      o.quality === 85 &&
      o.useMozJpeg === true &&
      o.resizeMode === 'fit' &&
      o.maxWidth === 2048 &&
      o.maxHeight === 2048 &&
      o.stripMetadata === true &&
      o.lossless === false,
  },
  {
    id: 'compact-webp',
    domId: 'preset-compact-webp',
    label: 'Compact (WebP)',
    meta: '2048px · Q80 · Tiny',
    patch: {
      format: 'webp',
      quality: 80,
      lossless: false,
      effort: 4,
      resizeMode: 'fit',
      maxWidth: 2048,
      maxHeight: 2048,
      stripMetadata: true,
    },
    matches: (o) =>
      o.format === 'webp' &&
      o.quality === 80 &&
      o.lossless === false &&
      o.effort === 4 &&
      o.resizeMode === 'fit' &&
      o.maxWidth === 2048 &&
      o.maxHeight === 2048 &&
      o.stripMetadata === true,
  },
  {
    id: 'original-jpg',
    domId: 'preset-original-jpg',
    label: 'High-Res (JPG)',
    meta: 'Original · Q92 · MozJPEG',
    patch: {
      format: 'jpeg',
      quality: 92,
      useMozJpeg: true,
      resizeMode: 'original',
      stripMetadata: true,
      lossless: false,
    },
    matches: (o) =>
      o.format === 'jpeg' &&
      o.quality === 92 &&
      o.useMozJpeg === true &&
      o.resizeMode === 'original' &&
      o.stripMetadata === true &&
      o.lossless === false,
  },
  {
    id: 'scan-pdf',
    domId: 'preset-scan-pdf',
    label: 'Scan → A4 PDF',
    meta: 'A4 · 2400px · Q85',
    patch: {
      format: 'pdf',
      quality: 85,
      lossless: false,
      pdfPageSize: 'a4',
      resizeMode: 'fit',
      maxWidth: 2400,
      maxHeight: 2400,
      stripMetadata: true,
    },
    matches: (o) =>
      o.format === 'pdf' &&
      o.quality === 85 &&
      o.lossless === false &&
      o.pdfPageSize === 'a4' &&
      o.resizeMode === 'fit' &&
      o.maxWidth === 2400 &&
      o.maxHeight === 2400 &&
      o.stripMetadata === true,
  },
];

const HARDWARE_CORES = Math.max(
  1,
  Math.min(8, typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4),
);
const DEFAULT_WORKERS = Math.max(1, Math.min(4, HARDWARE_CORES));

const options: ConversionOptions = {
  format: 'webp',
  quality: 82,
  lossless: false,
  effort: 4,
  useMozJpeg: true,
  optimizePng: true,
  resizeMode: 'original',
  maxWidth: 1920,
  maxHeight: 1080,
  scalePercent: 50,
  fitStrategy: 'contain',
  matteColor: '#ffffff',
  stripMetadata: true,
  icoSizes: [16, 32, 48, 64, 128, 256],
  pdfPageSize: 'fit',
  pdfDpi: 150,
};

const engineSettings: EngineSettings = {
  maxWorkers: DEFAULT_WORKERS,
  memoryBudgetMB: 1024,
};

const workerPool = new ConversionWorkerPool(engineSettings);

let items: FileItem[] = [];
let telemetry: PoolTelemetry = {
  activeWorkers: 0,
  maxWorkers: engineSettings.maxWorkers,
  activeMemoryMB: 0,
  budgetMemoryMB: engineSettings.memoryBudgetMB,
  queuedJobs: 0,
  throttledForMemory: false,
};

let offlineReady = false;
let isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
let storageChecked = false;
let opfsReady = false;
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let settingsDirtySinceRun = false;
let isZipping = false;
let zipProgressLabel = '';
let isSharing = false;
let generatingSample: 'studio' | 'big-6k' | null = null;
let draggedQueueId: string | null = null;

type AppRoute = { view: 'converter' } | { view: 'scanner' } | { view: 'guide'; tab: GuideTab };
let currentRoute: AppRoute = { view: 'converter' };
let guideController: GuideViewController | null = null;
let scannerController: ScannerViewController | null = null;
let mobileMenuOpen = false;

const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

// ---- Appearance (Dark/Light/System Theme & Liquid Glass Display) ----

type ThemePreference = 'light' | 'dark' | 'system';
type ResolvedTheme = 'light' | 'dark';
type GlassMode = 'on' | 'off';

const THEME_STORAGE_KEY = 'pixelforge-theme';
const GLASS_STORAGE_KEY = 'pixelforge-glass';
const THEME_COLOR_DARK = '#0b0e14';
const THEME_COLOR_LIGHT = '#f6f5f2';

const THEME_ICONS: Record<ThemePreference, string> = {
  system:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></svg>',
  dark:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" /></svg>',
  light:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg>',
};

const darkMediaQuery: MediaQueryList | null =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

const desktopMediaQuery: MediaQueryList | null =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(min-width: 641px)')
    : null;

const reducedMotionMediaQuery: MediaQueryList | null =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

const HAPTIC_TAP_SELECTOR =
  '.btn:not(:disabled), .preset-btn:not(:disabled), .format-btn:not(:disabled), .appearance-btn:not(:disabled), .topbar-menu-btn:not(:disabled), .guide-tab:not(:disabled), .book-format-tab:not(:disabled), .popover-item:not(:disabled), .scanner-filter-pill:not(:disabled), .scanner-aspect-chip:not(:disabled), .scanner-step-tab:not(:disabled), .accordion-summary, .inspector-accordion-summary';

function triggerHaptic(pattern: number | number[] = 10): void {
  if (reducedMotionMediaQuery?.matches) return;
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(pattern);
    } catch {
      // Ignore vibrate errors on restricted or unsupported browsers
    }
  }
}

function readStoredTheme(): ThemePreference {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') {
      return saved;
    }
  } catch {
    // Ignore storage access errors (private browsing / restricted storage)
  }
  return 'system';
}

function readStoredGlass(): GlassMode {
  try {
    const saved = window.localStorage.getItem(GLASS_STORAGE_KEY);
    if (saved === 'off') return 'off';
  } catch {
    // Ignore storage access errors
  }
  return 'on';
}

function persistAppearanceValue(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage access errors
  }
}

function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'dark' || pref === 'light') return pref;
  return darkMediaQuery?.matches ? 'dark' : 'light';
}

let themePreference: ThemePreference = readStoredTheme();
let glassMode: GlassMode = readStoredGlass();

function syncAppearanceControls(): void {
  const resolved = resolveTheme(themePreference);
  const label =
    themePreference === 'system' ? 'Auto' : themePreference === 'dark' ? 'Dark' : 'Light';
  const nextHint =
    themePreference === 'system'
      ? `Theme: Auto (${resolved === 'dark' ? 'Dark' : 'Light'} via system) — click to switch to Dark`
      : themePreference === 'dark'
        ? 'Theme: Dark — click to switch to Light'
        : 'Theme: Light — click to switch to Auto (System)';

  const themeBtn = document.getElementById('theme-toggle-btn') as HTMLButtonElement | null;
  if (themeBtn) {
    themeBtn.innerHTML = `${THEME_ICONS[themePreference]}<span>${label}</span>`;
    themeBtn.title = nextHint;
    themeBtn.dataset.themeMode = themePreference;
  }

  const isGlassOn = glassMode === 'on';
  const glassBtn = document.getElementById('glass-toggle-btn') as HTMLButtonElement | null;
  if (glassBtn) {
    glassBtn.classList.toggle('active', isGlassOn);
    glassBtn.setAttribute('aria-pressed', String(isGlassOn));
    glassBtn.title = isGlassOn
      ? 'Liquid Glass display: On — click for solid studio surface'
      : 'Liquid Glass display: Off — click to enable translucent glass';
  }

  const mobileThemeIcon = document.getElementById('mobile-theme-icon');
  const mobileThemeVal = document.getElementById('mobile-theme-val');
  const mobileThemeBtn = document.getElementById('mobile-theme-btn');
  if (mobileThemeIcon) mobileThemeIcon.innerHTML = THEME_ICONS[themePreference];
  if (mobileThemeVal) mobileThemeVal.textContent = label;
  if (mobileThemeBtn) mobileThemeBtn.setAttribute('aria-label', `Theme: ${label}`);

  const mobileGlassVal = document.getElementById('mobile-glass-val');
  const mobileGlassBtn = document.getElementById('mobile-glass-btn');
  if (mobileGlassVal) mobileGlassVal.textContent = isGlassOn ? 'On' : 'Off';
  if (mobileGlassBtn) {
    mobileGlassBtn.classList.toggle('active', isGlassOn);
    mobileGlassBtn.setAttribute('aria-label', `Liquid Glass: ${isGlassOn ? 'On' : 'Off'}`);
  }
}

function applyAppearance(): void {
  const resolved = resolveTheme(themePreference);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.glass = glassMode;

  const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (themeMeta) {
    themeMeta.content = resolved === 'dark' ? THEME_COLOR_DARK : THEME_COLOR_LIGHT;
  }

  syncAppearanceControls();
}

function cycleThemePreference(): void {
  themePreference =
    themePreference === 'system'
      ? 'dark'
      : themePreference === 'dark'
        ? 'light'
        : 'system';
  persistAppearanceValue(THEME_STORAGE_KEY, themePreference);
  applyAppearance();

  const resolved = resolveTheme(themePreference);
  if (themePreference === 'system') {
    showToast(`Theme synced with system (${resolved === 'dark' ? 'Dark' : 'Light'})`, 2200);
  } else if (themePreference === 'dark') {
    showToast('Dark mode enabled', 2200);
  } else {
    showToast('Light mode enabled', 2200);
  }
}

function toggleGlassMode(): void {
  glassMode = glassMode === 'on' ? 'off' : 'on';
  persistAppearanceValue(GLASS_STORAGE_KEY, glassMode);
  applyAppearance();
  showToast(
    glassMode === 'on' ? 'Liquid Glass display enabled' : 'Solid studio surface enabled',
    2400,
  );
}

function canShareFiles(files: File[]): boolean {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.share !== 'function' ||
    typeof navigator.canShare !== 'function'
  ) {
    return false;
  }
  try {
    return navigator.canShare({ files });
  } catch {
    return false;
  }
}

const supportsFileShare: boolean = (() => {
  try {
    if (typeof File === 'undefined') return false;
    return canShareFiles([new File([''], 't.jpg', { type: 'image/jpeg' })]);
  } catch {
    return false;
  }
})();

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

// ---- Utilities ----

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generateId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `pf-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function setVisible(el: HTMLElement | null, visible: boolean): void {
  if (!el) return;
  el.style.display = visible ? '' : 'none';
}

function stripExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

function formatCode(fmt: string): string {
  if (fmt === 'jpeg') return 'JPG';
  if (fmt === 'unknown') return 'IMG';
  return fmt.toUpperCase();
}

function effortLabel(effort: number): string {
  if (effort <= 2) return `${effort} · Fast`;
  if (effort <= 5) return `${effort} · Balanced`;
  if (effort <= 7) return `${effort} · High`;
  return `${effort} · Max`;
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

function showToast(message: string, durationMs = 3200): void {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.setAttribute('role', 'status');
  toast.textContent = message;
  stack.appendChild(toast);

  window.setTimeout(() => {
    toast.style.transition = 'opacity 180ms ease, transform 180ms ease';
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(6px)';
    window.setTimeout(() => toast.remove(), 200);
  }, durationMs);
}

function getFormatCaptionNote(format: OutputFormat): string {
  switch (format) {
    case 'tiff':
      return 'Uncompressed RGBA · Lossless';
    case 'gif':
      return '256-color palette · 1-bit Alpha';
    case 'bmp':
      return '24-bit uncompressed · Matte fill';
    case 'svg':
      return 'Embedded PNG viewBox wrapper';
    default:
      return '';
  }
}

function formatSpecTags(format: OutputFormat): string {
  const spec = FORMAT_SPECS[format];
  const tags: string[] = [];
  if (spec.supportsQuality && spec.supportsLossless) tags.push('Lossy / Lossless');
  else if (spec.supportsLossless) tags.push('Lossless');
  else if (spec.supportsQuality) tags.push('Lossy');
  else tags.push('Indexed');
  tags.push(spec.supportsAlpha ? 'Alpha' : 'Opaque');
  return tags.join(' · ');
}

function formatResizeSummary(hasPdfInQueue: boolean): string {
  let base: string;
  if (options.resizeMode === 'original') {
    base = 'Original';
  } else if (options.resizeMode === 'fit') {
    base = `Fit ${options.maxWidth}×${options.maxHeight}`;
  } else if (options.resizeMode === 'exact') {
    base = `${options.maxWidth}×${options.maxHeight} ${options.fitStrategy}`;
  } else {
    base = `${options.scalePercent}%`;
  }
  return hasPdfInQueue ? `${base} · ${options.pdfDpi} DPI` : base;
}

function formatEngineSummary(): string {
  const privacy = options.stripMetadata ? 'EXIF Strip' : 'EXIF Keep';
  const workers = `${engineSettings.maxWorkers}W`;
  const mem =
    engineSettings.memoryBudgetMB >= 1024
      ? `${engineSettings.memoryBudgetMB / 1024} GB`
      : `${engineSettings.memoryBudgetMB} MB`;
  return `${privacy} · ${workers} · ${mem}`;
}

// ---- URL Hash Routing & Mobile Popover ----

function parseHashRoute(rawHash: string): AppRoute {
  const cleaned = rawHash.replace(/^#\/?/, '').replace(/\/+$/, '').trim().toLowerCase();
  if (!cleaned) return { view: 'converter' };
  if (cleaned === 'scanner' || cleaned === 'scan') {
    return { view: 'scanner' };
  }
  if (cleaned === 'guide' || cleaned === 'guide/overview' || cleaned === 'guide/how-it-works') {
    return { view: 'guide', tab: 'overview' };
  }
  if (cleaned === 'guide/formats') {
    return { view: 'guide', tab: 'formats' };
  }
  if (cleaned === 'guide/install') {
    return { view: 'guide', tab: 'install' };
  }
  if (cleaned === 'guide/engine') {
    return { view: 'guide', tab: 'engine' };
  }
  if (cleaned.startsWith('guide/')) {
    return { view: 'guide', tab: 'overview' };
  }
  return { view: 'converter' };
}

function routeToHash(route: AppRoute): string {
  if (route.view === 'converter') return '';
  if (route.view === 'scanner') return '#scanner';
  if (route.tab === 'overview') return '#guide';
  return `#guide/${route.tab}`;
}

function setMobileMenuOpen(open: boolean, opts?: { restoreFocus?: boolean }): void {
  mobileMenuOpen = open;
  const popover = document.getElementById('mobile-nav-popover');
  const menuBtn = document.getElementById('mobile-menu-btn') as HTMLButtonElement | null;
  if (popover) popover.hidden = !open;
  if (menuBtn) {
    menuBtn.setAttribute('aria-expanded', String(open));
    menuBtn.classList.toggle('active', open);
  }
  if (!open && opts?.restoreFocus && menuBtn) {
    menuBtn.focus();
  }
}

function syncGuideRuntime(): void {
  guideController?.syncRuntime({
    isOnline,
    offlineReady,
    storageChecked,
    opfsReady,
    telemetry,
    hardwareCores: HARDWARE_CORES,
    canNativeInstall: deferredInstallPrompt !== null,
    isInstalledStandalone: isAppInstalledStandalone(),
    generatingSample,
  });
}

function applyRoute(route: AppRoute): void {
  const prevView = currentRoute.view;
  const viewChanged = prevView !== route.view;
  currentRoute = route;
  setMobileMenuOpen(false);

  const converterView = document.getElementById('converter-view');
  const scannerViewEl = document.getElementById('scanner-view');
  const guideViewEl = document.getElementById('guide-view');
  const isConverter = route.view === 'converter';
  const isScanner = route.view === 'scanner';
  const isGuide = route.view === 'guide';

  if (converterView) converterView.hidden = !isConverter;
  if (scannerViewEl) scannerViewEl.hidden = !isScanner;
  if (guideViewEl) guideViewEl.hidden = !isGuide;

  const desktopScannerBtn = document.getElementById('scanner-nav-btn');
  if (desktopScannerBtn) {
    desktopScannerBtn.classList.toggle('active', isScanner);
    if (isScanner) desktopScannerBtn.setAttribute('aria-current', 'page');
    else desktopScannerBtn.removeAttribute('aria-current');
  }

  const mobileScannerBtn = document.getElementById('mobile-scanner-btn');
  if (mobileScannerBtn) {
    mobileScannerBtn.classList.toggle('active', isScanner);
  }

  const desktopGuideBtn = document.getElementById('guide-toggle-btn');
  if (desktopGuideBtn) {
    desktopGuideBtn.classList.toggle('active', isGuide);
    if (isGuide) desktopGuideBtn.setAttribute('aria-current', 'page');
    else desktopGuideBtn.removeAttribute('aria-current');
  }

  const mobileGuideBtn = document.getElementById('mobile-guide-btn');
  if (mobileGuideBtn) {
    mobileGuideBtn.classList.toggle('active', isGuide);
  }

  if (prevView === 'scanner' && !isScanner) {
    scannerController?.onHide();
  }
  if (isScanner) {
    scannerController?.onShow();
  }

  if (route.view === 'guide') {
    guideController?.setActiveTab(route.tab);
    syncGuideRuntime();
  }

  if (viewChanged) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

function navigateTo(route: AppRoute, opts?: { replace?: boolean }): void {
  const targetHash = routeToHash(route);
  if (targetHash === '') {
    if (window.location.hash !== '') {
      const cleanUrl = window.location.pathname + window.location.search;
      if (opts?.replace) {
        window.history.replaceState(null, '', cleanUrl);
      } else {
        window.history.pushState(null, '', cleanUrl);
      }
    }
  } else if (window.location.hash !== targetHash) {
    if (opts?.replace) {
      window.history.replaceState(null, '', targetHash);
    } else {
      window.history.pushState(null, '', targetHash);
    }
  }
  applyRoute(route);
}

async function handleInstallAction(): Promise<void> {
  if (!deferredInstallPrompt) {
    openInstallModal(() => showToast('Link copied — open in Safari or Chrome to install.'));
    return;
  }
  await deferredInstallPrompt.prompt();
  const { outcome } = await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  updateRuntimeChips();
  if (outcome === 'accepted') {
    showToast('PixelForge installed as a standalone local app.');
  }
}

// ---- Recursive Drop Traversal ----

async function extractDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const dtItems = Array.from(dataTransfer.items ?? []);
  const entries = dtItems
    .map((item) => item.webkitGetAsEntry?.())
    .filter((entry): entry is FileSystemEntry => entry != null);

  if (entries.length === 0) {
    return Array.from(dataTransfer.files ?? []);
  }

  const collected: File[] = [];

  async function walk(entry: FileSystemEntry): Promise<void> {
    if (entry.isFile) {
      await new Promise<void>((resolve) => {
        (entry as FileSystemFileEntry).file(
          (file) => {
            collected.push(file);
            resolve();
          },
          () => resolve(),
        );
      });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      await new Promise<void>((resolve) => {
        const readBatch = (): void => {
          reader.readEntries(
            async (batch) => {
              if (batch.length === 0) {
                resolve();
                return;
              }
              for (const child of batch) {
                await walk(child);
              }
              readBatch();
            },
            () => resolve(),
          );
        };
        readBatch();
      });
    }
  }

  for (const entry of entries) {
    await walk(entry);
  }
  return collected;
}

// ---- Initial Static Shell Mount ----

function mountApp(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const isInstalled = isAppInstalledStandalone();

  root.innerHTML = `
    <div class="app-shell">
      <div class="glass-backdrop" aria-hidden="true">
        <span class="glass-orb glass-orb-blue"></span>
        <span class="glass-orb glass-orb-mint"></span>
        <span class="glass-orb glass-orb-coral"></span>
        <span class="glass-orb glass-orb-amber"></span>
      </div>

      <header class="topbar">
        <div class="topbar-inner">
          <button type="button" class="brand brand-btn" id="brand-home-btn" aria-label="PixelForge Converter">
            <div class="brand-mark" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="4" />
                <path d="M9 3v18M3 9h18" />
                <circle cx="15.5" cy="15.5" r="2.5" fill="currentColor" stroke="none" />
              </svg>
            </div>
            <h1 class="brand-title">PixelForge</h1>
          </button>

          <nav class="topbar-nav" aria-label="App navigation">
            <div class="topbar-desktop-actions">
              <button
                type="button"
                id="scanner-nav-btn"
                class="btn btn-ghost btn-sm topbar-scanner-btn"
                aria-label="Document Scanner workspace"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                  <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                  <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                  <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                  <line x1="7" y1="12" x2="17" y2="12" />
                </svg>
                <span>Scanner</span>
              </button>

              <button
                type="button"
                id="guide-toggle-btn"
                class="btn btn-ghost btn-sm topbar-guide-btn"
                aria-label="How It Works guide"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                  <path d="M12 17h.01" />
                </svg>
                <span>How It Works</span>
              </button>

              <div class="appearance-controls" role="group" aria-label="Appearance controls">
                <button
                  type="button"
                  id="theme-toggle-btn"
                  class="appearance-btn"
                  aria-label="Switch color theme"
                ></button>
                <button
                  type="button"
                  id="glass-toggle-btn"
                  class="appearance-btn${glassMode === 'on' ? ' active' : ''}"
                  aria-pressed="${glassMode === 'on'}"
                  aria-label="Toggle Liquid Glass display"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z" />
                    <path d="M12 8.2a3.8 3.8 0 0 0-2.7 6.48" opacity="0.65" />
                  </svg>
                  <span>Glass</span>
                </button>
              </div>

              <button
                type="button"
                id="install-pwa-btn"
                class="btn btn-mint btn-sm"
                ${isInstalled ? 'style="display: none;"' : ''}
              >
                Install App
              </button>
            </div>

            <div class="topbar-menu-wrap">
              <button
                type="button"
                id="mobile-menu-btn"
                class="btn btn-sm topbar-menu-btn"
                aria-haspopup="menu"
                aria-expanded="false"
                aria-controls="mobile-nav-popover"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <line x1="4" y1="7" x2="20" y2="7" />
                  <line x1="4" y1="12" x2="20" y2="12" />
                  <line x1="4" y1="17" x2="20" y2="17" />
                </svg>
                <span>Menu</span>
              </button>

              <div
                id="mobile-nav-popover"
                class="topbar-popover"
                role="menu"
                aria-label="Quick menu"
                hidden
              >
                <button type="button" id="mobile-theme-btn" class="popover-item" role="menuitem">
                  <span class="popover-item-left">
                    <span id="mobile-theme-icon" aria-hidden="true"></span>
                    <span>Theme</span>
                  </span>
                  <span class="popover-item-value" id="mobile-theme-val">Auto</span>
                </button>

                <button type="button" id="mobile-glass-btn" class="popover-item" role="menuitem">
                  <span class="popover-item-left">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z" />
                      <path d="M12 8.2a3.8 3.8 0 0 0-2.7 6.48" opacity="0.65" />
                    </svg>
                    <span>Liquid Glass</span>
                  </span>
                  <span class="popover-item-value" id="mobile-glass-val">${glassMode === 'on' ? 'On' : 'Off'}</span>
                </button>

                <button
                  type="button"
                  id="mobile-install-btn"
                  class="popover-item"
                  role="menuitem"
                  ${isInstalled ? 'style="display: none;"' : ''}
                >
                  <span class="popover-item-left">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="7 10 12 15 17 10" />
                      <line x1="12" y1="15" x2="12" y2="3" />
                    </svg>
                    <span>Install App</span>
                  </span>
                </button>

                <div class="popover-divider" role="separator"></div>

                <button type="button" id="mobile-scanner-btn" class="popover-item" role="menuitem">
                  <span class="popover-item-left">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                      <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                      <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                      <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                      <line x1="7" y1="12" x2="17" y2="12" />
                    </svg>
                    <span>Document Scanner</span>
                  </span>
                  <span class="popover-item-value">Studio</span>
                </button>

                <button type="button" id="mobile-guide-btn" class="popover-item" role="menuitem">
                  <span class="popover-item-left">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <circle cx="12" cy="12" r="10" />
                      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
                      <path d="M12 17h.01" />
                    </svg>
                    <span>How It Works</span>
                  </span>
                  <span class="popover-item-value">Guide</span>
                </button>
              </div>
            </div>
          </nav>
        </div>
      </header>

      <main class="workbench" id="converter-view">
        <section class="main-column" aria-label="Image workspace">
          <div class="dropzone" id="dropzone">
            <input
              type="file"
              id="photos-input"
              multiple
              accept="image/*"
              style="display: none;"
            />
            <input
              type="file"
              id="camera-input"
              accept="image/*"
              capture="environment"
              style="display: none;"
            />
            <input
              type="file"
              id="file-input"
              multiple
              accept="image/*,application/pdf,.pdf,.heic,.heif,.hif,.jxl,.tif,.tiff,.avif,.webp,.ico,.bmp,.svg"
              style="display: none;"
            />
            <input
              type="file"
              id="folder-input"
              multiple
              webkitdirectory
              style="display: none;"
            />

            <div class="dropzone-lead">
              <div class="dropzone-icon" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="3" y="3" width="18" height="18" rx="3" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <path d="m21 15-5-5L5 21" />
                </svg>
              </div>
              <h2 id="dropzone-heading">Add photos, images, or PDFs</h2>
            </div>

            <div class="dropzone-actions">
              <button type="button" id="pick-photos-btn" class="btn btn-primary">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="3" y="3" width="18" height="18" rx="2.5" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <path d="m21 15-5-5L5 21" />
                </svg>
                Choose Photos
              </button>
              <button type="button" id="take-photo-btn" class="btn btn-coral">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
                  <circle cx="12" cy="13" r="3" />
                </svg>
                Take Photo
              </button>
              <button type="button" id="pick-files-btn" class="btn">
                Files &amp; PDF
              </button>
              <button type="button" id="pick-folder-btn" class="btn btn-ghost">
                Folder
              </button>
              <button type="button" id="dropzone-scan-btn" class="btn btn-mint">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                  <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                  <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                  <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                  <line x1="7" y1="12" x2="17" y2="12" />
                </svg>
                Scan Document
              </button>
            </div>
          </div>

          <div class="telemetry-bar" id="telemetry-bar" style="display: none;">
            <div class="telemetry-metrics">
              <div class="telemetry-item">
                <span class="telemetry-label">Queue</span>
                <span class="telemetry-value mono" id="tel-queue-count">0 files</span>
              </div>
              <div class="telemetry-item">
                <span class="telemetry-label">Payload</span>
                <span class="telemetry-value mono" id="tel-bytes">0 B</span>
              </div>
              <div class="telemetry-item" id="tel-savings-wrap" style="display: none;">
                <span class="telemetry-label">Net Savings</span>
                <span class="telemetry-value mono savings" id="tel-savings">0%</span>
              </div>
              <span
                class="ram-throttled-pill"
                id="tel-ram-throttled-pill"
                style="display: none;"
                role="status"
              >
                RAM Throttled
              </span>
            </div>

            <div class="batch-actions">
              <button type="button" id="batch-convert-btn" class="btn btn-primary btn-sm">
                Convert All
              </button>
              <button type="button" id="batch-share-btn" class="btn btn-mint btn-sm" style="display: none;">
                Share / Save
              </button>
              <button type="button" id="batch-zip-btn" class="btn btn-dark btn-sm" disabled>
                Download ZIP
              </button>
              <button type="button" id="batch-book-btn" class="btn btn-mint btn-sm" style="display: none;">
                Create Book / Merge
              </button>
              <button type="button" id="batch-clear-btn" class="btn btn-danger-ghost btn-sm">
                Clear All
              </button>
            </div>
          </div>

          <div class="queue-panel" id="queue-panel" style="display: none;">
            <div class="queue-header">
              <div class="queue-header-title">
                <span>Conversion Queue</span>
                <span class="badge mono" id="queue-count-badge">0</span>
              </div>
              <div class="queue-header-right">
                <div class="queue-sort-tools" id="queue-sort-tools" style="display: none;">
                  <button
                    type="button"
                    id="queue-sort-natural-btn"
                    class="btn btn-ghost btn-xs"
                    title="Sort pages naturally by filename (1, 2, 10)"
                  >
                    Sort 1→9
                  </button>
                  <button
                    type="button"
                    id="queue-reverse-btn"
                    class="btn btn-ghost btn-xs"
                    title="Reverse current page order"
                  >
                    Reverse
                  </button>
                </div>
                <span class="section-hint mono" id="queue-target-summary">Target: WebP · Q82</span>
              </div>
            </div>
            <ul class="queue-list" id="queue-list"></ul>
          </div>
        </section>

        <aside class="inspector" aria-label="Conversion settings">
          <div class="inspector-section" id="phone-presets-section">
            <div class="section-head">
              <h2 class="section-title">Quick Phone Presets</h2>
              <span class="section-hint">1-tap</span>
            </div>
            <div class="preset-grid" id="preset-grid">
              ${PHONE_PRESETS.map(
                (preset) => `
                  <button
                    type="button"
                    id="${preset.domId}"
                    class="preset-btn"
                    data-preset="${preset.id}"
                    aria-pressed="false"
                  >
                    <span class="preset-title">${preset.label}</span>
                    <span class="preset-meta mono">${preset.meta}</span>
                  </button>
                `,
              ).join('')}
            </div>
          </div>

          <div class="inspector-section">
            <div class="section-head">
              <h2 class="section-title">Output Format</h2>
              <span class="section-hint mono" id="inspector-ext-hint">.webp</span>
            </div>

            <p class="format-group-label">Core Web</p>
            <div class="format-grid" id="core-format-grid">
              ${CORE_FORMATS.map(
                (fmt) => `
                  <button
                    type="button"
                    id="format-btn-${fmt}"
                    class="format-btn${fmt === options.format ? ' active' : ''}"
                    data-format="${fmt}"
                    aria-pressed="${fmt === options.format}"
                  >
                    ${FORMAT_SPECS[fmt].label}
                  </button>
                `,
              ).join('')}
            </div>

            <p class="format-group-label">Extended</p>
            <div class="format-grid extended" id="extended-format-grid">
              ${EXTENDED_FORMATS.map(
                (fmt) => `
                  <button
                    type="button"
                    id="format-btn-${fmt}"
                    class="format-btn${fmt === options.format ? ' active' : ''}"
                    data-format="${fmt}"
                    aria-pressed="${fmt === options.format}"
                  >
                    ${FORMAT_SPECS[fmt].label}
                  </button>
                `,
              ).join('')}
            </div>

            <div class="format-caption" id="format-caption">
              <strong id="format-engine-label">${FORMAT_SPECS[options.format].engineLabel}</strong>
              <span class="mono" id="format-hint-label">${formatSpecTags(options.format)}</span>
            </div>
          </div>

          <div class="inspector-section" id="compression-section">
            <div class="section-head">
              <h2 class="section-title">Quality &amp; Compression</h2>
            </div>

            <div class="control-row" id="quality-row">
              <div class="control-label-row">
                <label for="opt-quality">Quality</label>
                <span class="control-value" id="opt-quality-val">${options.quality}%</span>
              </div>
              <input
                type="range"
                id="opt-quality"
                min="1"
                max="100"
                step="1"
                value="${options.quality}"
              />
            </div>

            <div class="control-row" id="effort-row">
              <div class="control-label-row">
                <label for="opt-effort">Compression Effort</label>
                <span class="control-value" id="opt-effort-val">${effortLabel(options.effort)}</span>
              </div>
              <input
                type="range"
                id="opt-effort"
                min="1"
                max="9"
                step="1"
                value="${options.effort}"
              />
            </div>

            <div class="toggle-row" id="lossless-row">
              <label class="toggle-title" for="opt-lossless">Lossless Encoding</label>
              <label class="switch">
                <input type="checkbox" id="opt-lossless" ${options.lossless ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="toggle-row" id="mozjpeg-row" style="display: none;">
              <label class="toggle-title" for="opt-mozjpeg">MozJPEG WASM</label>
              <label class="switch">
                <input type="checkbox" id="opt-mozjpeg" ${options.useMozJpeg ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="toggle-row" id="oxipng-row" style="display: none;">
              <label class="toggle-title" for="opt-oxipng">OxiPNG Optimizer</label>
              <label class="switch">
                <input type="checkbox" id="opt-oxipng" ${options.optimizePng ? 'checked' : ''} />
                <span class="switch-track"></span>
              </label>
            </div>

            <div class="control-row" id="pdf-page-size-row" style="display: none;">
              <div class="field-group">
                <label for="opt-pdf-page-size">PDF Page Size</label>
                <select id="opt-pdf-page-size" class="select-input">
                  <option value="fit" ${options.pdfPageSize === 'fit' ? 'selected' : ''}>Fit to Image (Exact)</option>
                  <option value="a4" ${options.pdfPageSize === 'a4' ? 'selected' : ''}>A4 (Auto Orientation)</option>
                  <option value="a5" ${options.pdfPageSize === 'a5' ? 'selected' : ''}>A5 (Auto Orientation)</option>
                  <option value="letter" ${options.pdfPageSize === 'letter' ? 'selected' : ''}>US Letter (Auto Orientation)</option>
                </select>
              </div>
            </div>

            <div class="control-row" id="ico-sizes-row" style="display: none;">
              <div class="control-label-row">
                <span>Icon Resolutions (px)</span>
                <span class="control-value" id="opt-ico-count">${options.icoSizes.length} sizes</span>
              </div>
              <div class="ico-size-grid" id="ico-size-grid">
                ${ICO_SIZE_OPTIONS.map(
                  (sz) => `
                    <label class="ico-chip mono" for="opt-ico-${sz}">
                      <input
                        type="checkbox"
                        id="opt-ico-${sz}"
                        value="${sz}"
                        ${options.icoSizes.includes(sz) ? 'checked' : ''}
                      />
                      ${sz}
                    </label>
                  `,
                ).join('')}
              </div>
            </div>

            <p class="toggle-desc mono" id="fixed-codec-note" style="display: none; margin: 0;"></p>
          </div>

          <details class="inspector-accordion" id="accordion-resize">
            <summary class="inspector-accordion-summary">
              <span class="section-title">Resize &amp; Canvas</span>
              <span class="accordion-summary-right">
                <span class="accordion-summary-value mono" id="resize-hint">Original</span>
                <svg class="accordion-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </span>
            </summary>

            <div class="inspector-accordion-body">
              <div class="control-row" id="pdf-dpi-row" style="display: none;">
                <div class="field-group">
                  <label for="opt-pdf-dpi">PDF Render Resolution</label>
                  <select id="opt-pdf-dpi" class="select-input">
                    <option value="150" ${options.pdfDpi === 150 ? 'selected' : ''}>150 DPI · Standard</option>
                    <option value="200" ${options.pdfDpi === 200 ? 'selected' : ''}>200 DPI · Sharp</option>
                    <option value="300" ${options.pdfDpi === 300 ? 'selected' : ''}>300 DPI · Print</option>
                  </select>
                </div>
              </div>

              <div class="control-row">
                <div class="segmented" role="group" aria-label="Resize mode" id="resize-mode-group">
                  <button type="button" id="resize-mode-original" data-resize="original" class="active">Original</button>
                  <button type="button" id="resize-mode-fit" data-resize="fit">Fit</button>
                  <button type="button" id="resize-mode-exact" data-resize="exact">Exact</button>
                  <button type="button" id="resize-mode-percent" data-resize="percent">Scale %</button>
                </div>
              </div>

              <div class="control-row" id="resize-dims-row" style="display: none;">
                <div class="input-pair">
                  <div class="field-group">
                    <label for="opt-max-width" id="opt-max-width-label">Max Width (px)</label>
                    <input
                      type="number"
                      id="opt-max-width"
                      class="text-input mono"
                      min="1"
                      max="16384"
                      step="1"
                      value="${options.maxWidth}"
                    />
                  </div>
                  <div class="field-group">
                    <label for="opt-max-height" id="opt-max-height-label">Max Height (px)</label>
                    <input
                      type="number"
                      id="opt-max-height"
                      class="text-input mono"
                      min="1"
                      max="16384"
                      step="1"
                      value="${options.maxHeight}"
                    />
                  </div>
                </div>
              </div>

              <div class="control-row" id="resize-fit-row" style="display: none;">
                <div class="field-group">
                  <label for="opt-fit-strategy">Fit Strategy</label>
                  <select id="opt-fit-strategy" class="select-input">
                    <option value="contain" ${options.fitStrategy === 'contain' ? 'selected' : ''}>Contain (fit inside box)</option>
                    <option value="cover" ${options.fitStrategy === 'cover' ? 'selected' : ''}>Cover (center crop)</option>
                    <option value="stretch" ${options.fitStrategy === 'stretch' ? 'selected' : ''}>Stretch (exact fill)</option>
                  </select>
                </div>
              </div>

              <div class="control-row" id="resize-percent-row" style="display: none;">
                <div class="control-label-row">
                  <label for="opt-scale-percent">Scale Percentage</label>
                  <span class="control-value" id="opt-scale-percent-val">${options.scalePercent}%</span>
                </div>
                <input
                  type="range"
                  id="opt-scale-percent"
                  min="10"
                  max="200"
                  step="5"
                  value="${options.scalePercent}"
                />
              </div>

              <div class="color-row" id="matte-color-row" style="display: none;">
                <label class="toggle-title" for="opt-matte-color">Background Matte</label>
                <div class="color-picker-wrap">
                  <span class="mono section-hint" id="opt-matte-hex">${options.matteColor.toUpperCase()}</span>
                  <input
                    type="color"
                    id="opt-matte-color"
                    class="color-input"
                    value="${options.matteColor}"
                  />
                </div>
              </div>
            </div>
          </details>

          <details class="inspector-accordion" id="accordion-engine">
            <summary class="inspector-accordion-summary">
              <span class="section-title">Engine &amp; Privacy</span>
              <span class="accordion-summary-right">
                <span class="accordion-summary-value mono" id="engine-summary-hint">${formatEngineSummary()}</span>
                <svg class="accordion-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </span>
            </summary>

            <div class="inspector-accordion-body">
              <div class="control-row">
                <div class="toggle-row">
                  <label class="toggle-title" for="opt-strip-metadata">Strip EXIF &amp; GPS</label>
                  <label class="switch">
                    <input type="checkbox" id="opt-strip-metadata" ${options.stripMetadata ? 'checked' : ''} />
                    <span class="switch-track"></span>
                  </label>
                </div>
              </div>

              <div class="control-row">
                <div class="control-label-row">
                  <label for="engine-workers">Parallel Workers</label>
                  <span class="control-value" id="engine-workers-val">${engineSettings.maxWorkers} / ${HARDWARE_CORES} cores</span>
                </div>
                <input
                  type="range"
                  id="engine-workers"
                  min="1"
                  max="${HARDWARE_CORES}"
                  step="1"
                  value="${engineSettings.maxWorkers}"
                />
              </div>

              <div class="control-row">
                <div class="field-group">
                  <label for="engine-memory">Memory Budget</label>
                  <select id="engine-memory" class="select-input">
                    <option value="512" ${engineSettings.memoryBudgetMB === 512 ? 'selected' : ''}>512 MB · Conservative</option>
                    <option value="1024" ${engineSettings.memoryBudgetMB === 1024 ? 'selected' : ''}>1024 MB · Balanced</option>
                    <option value="2048" ${engineSettings.memoryBudgetMB === 2048 ? 'selected' : ''}>2048 MB · High Throughput</option>
                  </select>
                </div>
              </div>

              <div class="inspector-memory-box">
                <div class="memory-meter">
                  <div class="telemetry-item">
                    <span class="telemetry-label" id="tel-ram-label">RAM Budget</span>
                    <span class="telemetry-value mono" id="tel-ram-value">0 / ${engineSettings.memoryBudgetMB} MB</span>
                  </div>
                  <div class="memory-track" aria-hidden="true">
                    <div class="memory-fill" id="tel-ram-fill" style="width: 0%;"></div>
                  </div>
                </div>
              </div>
            </div>
          </details>

          <div class="inspector-cta">
            <button type="button" id="inspector-convert-btn" class="btn btn-primary" disabled>
              Add Images or PDFs to Convert
            </button>
            <button type="button" id="inspector-zip-btn" class="btn btn-dark" disabled>
              Download All (.zip)
            </button>
            <button type="button" id="inspector-book-btn" class="btn btn-mint" style="display: none;">
              Create Book / Merge
            </button>
          </div>
        </aside>
      </main>

      <section class="scanner-view" id="scanner-view" aria-label="Document Scanner Workspace" hidden></section>
      <section class="guide-view" id="guide-view" aria-label="PixelForge Guide" hidden></section>

      <div class="toast-stack" id="toast-stack" aria-live="polite"></div>
    </div>
  `;

  const scannerViewEl = document.getElementById('scanner-view');
  if (scannerViewEl) {
    scannerController = mountScannerView(scannerViewEl, {
      onBackToConverter: () => navigateTo({ view: 'converter' }),
      onSendToQueue: async (files) => {
        await addFiles(files);
        navigateTo({ view: 'converter' });
        showToast(
          `Added ${files.length} scanned ${files.length === 1 ? 'page' : 'pages'} to Converter queue.`,
        );
      },
      onOpenInBookStudio: async (files) => {
        await addFiles(files);
        navigateTo({ view: 'converter' });
        handleOpenBookStudio();
      },
      onToast: (msg) => showToast(msg),
      onHaptic: (pattern) => triggerHaptic(pattern),
      workerPool,
      getConversionOptions: () => ({
        ...options,
        icoSizes: [...options.icoSizes],
      }),
      supportsFileShare,
    });
  }

  const guideViewEl = document.getElementById('guide-view');
  if (guideViewEl) {
    guideController = mountGuideView(guideViewEl, {
      onBack: () => navigateTo({ view: 'converter' }),
      onSelectTab: (tab) => navigateTo({ view: 'guide', tab }),
      onGenerateSample: (preset) => {
        void handleGenerateSample(preset);
      },
      onTriggerInstall: () => {
        void handleInstallAction();
      },
      onCopyLink: () => {
        showToast('App link copied to clipboard.');
      },
    });
  }

  bindEvents();
  applyAppearance();
  syncInspectorUI();
  updateRuntimeChips();
  updateWorkspaceVisibility();
  applyRoute(parseHashRoute(window.location.hash));
}

// ---- Reactive In-Place Updaters (Preserve Focus & Smooth Progress Transitions) ----

function updateRuntimeChips(): void {
  const showInstall = !isAppInstalledStandalone();
  setVisible(document.getElementById('install-pwa-btn'), showInstall);
  setVisible(document.getElementById('mobile-install-btn'), showInstall);
  syncGuideRuntime();
}

function syncInspectorUI(): void {
  const spec = FORMAT_SPECS[options.format];

  // Quick phone presets active highlight
  for (const preset of PHONE_PRESETS) {
    const btn = document.getElementById(preset.domId);
    if (!btn) continue;
    const isActive = preset.matches(options);
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  }

  // Format buttons
  document.querySelectorAll<HTMLButtonElement>('.format-btn[data-format]').forEach((btn) => {
    const isActive = btn.dataset.format === options.format;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  });

  const extHint = document.getElementById('inspector-ext-hint');
  if (extHint) extHint.textContent = `.${spec.ext}`;

  const engineLabel = document.getElementById('format-engine-label');
  if (engineLabel) engineLabel.textContent = spec.engineLabel;

  const hintLabel = document.getElementById('format-hint-label');
  if (hintLabel) hintLabel.textContent = formatSpecTags(options.format);

  // Quality & Compression section
  const qualityRow = document.getElementById('quality-row');
  const qualityInput = document.getElementById('opt-quality') as HTMLInputElement | null;
  const qualityVal = document.getElementById('opt-quality-val');
  const showQuality = spec.supportsQuality;
  setVisible(qualityRow, showQuality);
  if (qualityInput && qualityVal) {
    const losslessLock = spec.supportsLossless && options.lossless;
    qualityInput.disabled = losslessLock;
    qualityVal.textContent = losslessLock ? 'Lossless' : `${options.quality}%`;
  }

  const effortRow = document.getElementById('effort-row');
  const effortVal = document.getElementById('opt-effort-val');
  const showEffort =
    options.format === 'webp' ||
    options.format === 'avif' ||
    options.format === 'jxl' ||
    (options.format === 'png' && options.optimizePng);
  setVisible(effortRow, showEffort);
  if (effortVal) {
    effortVal.textContent =
      options.format === 'png'
        ? `OxiPNG L${Math.min(3, Math.max(1, Math.round(options.effort / 3)))}`
        : effortLabel(options.effort);
  }

  const losslessRow = document.getElementById('lossless-row');
  setVisible(
    losslessRow,
    options.format === 'webp' ||
      options.format === 'avif' ||
      options.format === 'jxl' ||
      options.format === 'pdf',
  );

  setVisible(document.getElementById('mozjpeg-row'), options.format === 'jpeg');
  setVisible(document.getElementById('oxipng-row'), options.format === 'png');
  setVisible(document.getElementById('pdf-page-size-row'), options.format === 'pdf');
  setVisible(document.getElementById('ico-sizes-row'), options.format === 'ico');

  const hasPdfInQueue = items.some((i) => i.detectedFormat === 'pdf');
  setVisible(document.getElementById('pdf-dpi-row'), hasPdfInQueue);

  const icoCount = document.getElementById('opt-ico-count');
  if (icoCount) {
    icoCount.textContent = `${options.icoSizes.length} ${options.icoSizes.length === 1 ? 'size' : 'sizes'}`;
  }

  const fixedNote = document.getElementById('fixed-codec-note');
  const noteText = getFormatCaptionNote(options.format);
  if (fixedNote) {
    fixedNote.textContent = noteText;
    setVisible(fixedNote, noteText.length > 0);
  }

  // Resize accordion & live summary
  document.querySelectorAll<HTMLButtonElement>('#resize-mode-group button').forEach((btn) => {
    const active = btn.dataset.resize === options.resizeMode;
    btn.classList.toggle('active', active);
  });

  const resizeHint = document.getElementById('resize-hint');
  if (resizeHint) {
    resizeHint.textContent = formatResizeSummary(hasPdfInQueue);
  }

  setVisible(
    document.getElementById('resize-dims-row'),
    options.resizeMode === 'fit' || options.resizeMode === 'exact',
  );
  setVisible(document.getElementById('resize-fit-row'), options.resizeMode === 'exact');
  setVisible(document.getElementById('resize-percent-row'), options.resizeMode === 'percent');

  const wLabel = document.getElementById('opt-max-width-label');
  const hLabel = document.getElementById('opt-max-height-label');
  if (wLabel && hLabel) {
    wLabel.textContent = options.resizeMode === 'exact' ? 'Width (px)' : 'Max Width (px)';
    hLabel.textContent = options.resizeMode === 'exact' ? 'Height (px)' : 'Max Height (px)';
  }

  const scaleVal = document.getElementById('opt-scale-percent-val');
  if (scaleVal) scaleVal.textContent = `${options.scalePercent}%`;

  // Matte color for opaque formats (JPEG, BMP, PDF) or when PDF input is present
  setVisible(document.getElementById('matte-color-row'), !spec.supportsAlpha || hasPdfInQueue);
  const matteHex = document.getElementById('opt-matte-hex');
  if (matteHex) matteHex.textContent = options.matteColor.toUpperCase();

  // Engine & Privacy accordion live summary
  const engineSummaryHint = document.getElementById('engine-summary-hint');
  if (engineSummaryHint) {
    engineSummaryHint.textContent = formatEngineSummary();
  }

  const workersVal = document.getElementById('engine-workers-val');
  if (workersVal) {
    workersVal.textContent = `${engineSettings.maxWorkers} / ${HARDWARE_CORES} ${HARDWARE_CORES === 1 ? 'core' : 'cores'}`;
  }

  // Queue header summary
  const targetSummary = document.getElementById('queue-target-summary');
  if (targetSummary) {
    const qPart = spec.supportsQuality
      ? options.lossless
        ? ' · Lossless'
        : ` · Q${options.quality}`
      : '';
    const pagePart =
      options.format === 'pdf'
        ? ` · ${
            options.pdfPageSize === 'a4'
              ? 'A4'
              : options.pdfPageSize === 'a5'
                ? 'A5'
                : options.pdfPageSize === 'letter'
                  ? 'Letter'
                  : 'Fit'
          }`
        : '';
    targetSummary.textContent = `Target: ${spec.label}${qPart}${pagePart}`;
  }

  updateBatchAndCtaState();
}

function updateWorkspaceVisibility(): void {
  const hasFiles = items.length > 0;
  const dropzone = document.getElementById('dropzone');
  const heading = document.getElementById('dropzone-heading');

  if (dropzone) {
    dropzone.classList.toggle('compact', hasFiles);
  }
  if (heading) {
    heading.textContent = hasFiles
      ? 'Add more images or PDFs'
      : 'Add photos, images, or PDFs';
  }

  setVisible(document.getElementById('telemetry-bar'), hasFiles);
  setVisible(document.getElementById('queue-panel'), hasFiles);

  syncInspectorUI();
  updateTelemetryBar();
}

function updateTelemetryBar(): void {
  const countEl = document.getElementById('tel-queue-count');
  const bytesEl = document.getElementById('tel-bytes');
  const savingsWrap = document.getElementById('tel-savings-wrap');
  const savingsEl = document.getElementById('tel-savings');
  const throttledPill = document.getElementById('tel-ram-throttled-pill');
  const ramLabel = document.getElementById('tel-ram-label');
  const ramVal = document.getElementById('tel-ram-value');
  const ramFill = document.getElementById('tel-ram-fill');
  const countBadge = document.getElementById('queue-count-badge');

  const totalCount = items.length;
  const doneItems = items.filter((i) => i.status === 'done' && i.outputSize !== undefined);
  const doneCount = doneItems.length;

  if (countBadge) countBadge.textContent = String(totalCount);

  if (countEl) {
    countEl.textContent =
      doneCount > 0 ? `${doneCount} / ${totalCount} done` : `${totalCount} ${totalCount === 1 ? 'file' : 'files'}`;
  }

  const totalInputBytes = items.reduce((sum, i) => sum + i.size, 0);
  const doneInputBytes = doneItems.reduce((sum, i) => sum + i.size, 0);
  const doneOutputBytes = doneItems.reduce((sum, i) => sum + (i.outputSize ?? 0), 0);

  if (bytesEl) {
    bytesEl.textContent =
      doneCount > 0
        ? `${formatBytes(totalInputBytes)} → ${formatBytes(doneOutputBytes)}`
        : formatBytes(totalInputBytes);
  }

  if (savingsWrap && savingsEl) {
    if (doneCount > 0 && doneInputBytes > 0) {
      setVisible(savingsWrap, true);
      const pct = ((doneInputBytes - doneOutputBytes) / doneInputBytes) * 100;
      const diffBytes = doneInputBytes - doneOutputBytes;
      if (pct >= 0) {
        savingsEl.className = 'telemetry-value mono savings';
        savingsEl.textContent = `-${pct.toFixed(1)}% (${formatBytes(diffBytes)})`;
      } else {
        savingsEl.className = 'telemetry-value mono';
        savingsEl.textContent = `+${Math.abs(pct).toFixed(1)}%`;
      }
    } else {
      setVisible(savingsWrap, false);
    }
  }

  setVisible(throttledPill, telemetry.throttledForMemory);

  if (ramLabel && ramVal && ramFill) {
    const pct = Math.min(100, Math.round((telemetry.activeMemoryMB / telemetry.budgetMemoryMB) * 100));
    ramLabel.textContent = telemetry.throttledForMemory
      ? `RAM Throttled · ${telemetry.activeWorkers}/${telemetry.maxWorkers} W`
      : `RAM Budget · ${telemetry.activeWorkers}/${telemetry.maxWorkers} W`;
    ramVal.textContent = `${telemetry.activeMemoryMB} / ${telemetry.budgetMemoryMB} MB`;
    ramFill.style.width = `${pct}%`;
    ramFill.classList.toggle('throttled', telemetry.throttledForMemory || pct >= 85);
  }

  syncGuideRuntime();
}

function updateBatchAndCtaState(): void {
  const total = items.length;
  const processingCount = items.filter((i) => i.status === 'processing').length;
  const pendingCount = items.filter((i) => i.status === 'queued' || i.status === 'error').length;
  const doneCount = items.filter((i) => i.status === 'done' && i.storageKey).length;

  const batchConvertBtn = document.getElementById('batch-convert-btn') as HTMLButtonElement | null;
  const batchShareBtn = document.getElementById('batch-share-btn') as HTMLButtonElement | null;
  const batchZipBtn = document.getElementById('batch-zip-btn') as HTMLButtonElement | null;
  const batchBookBtn = document.getElementById('batch-book-btn') as HTMLButtonElement | null;
  const batchClearBtn = document.getElementById('batch-clear-btn') as HTMLButtonElement | null;
  const inspectorConvertBtn = document.getElementById('inspector-convert-btn') as HTMLButtonElement | null;
  const inspectorZipBtn = document.getElementById('inspector-zip-btn') as HTMLButtonElement | null;
  const inspectorBookBtn = document.getElementById('inspector-book-btn') as HTMLButtonElement | null;
  const queueSortTools = document.getElementById('queue-sort-tools');

  const isBusy = processingCount > 0;

  if (queueSortTools) {
    setVisible(queueSortTools, total >= 2);
  }

  if (batchConvertBtn) {
    batchConvertBtn.disabled = total === 0 || isBusy;
    if (isBusy) {
      batchConvertBtn.textContent = `Converting (${processingCount})…`;
    } else if (pendingCount === 0 && doneCount > 0) {
      batchConvertBtn.textContent = 'Re-convert All';
    } else {
      batchConvertBtn.textContent = 'Convert All';
    }
  }

  if (inspectorConvertBtn) {
    inspectorConvertBtn.disabled = total === 0 || isBusy;
    if (total === 0) {
      inspectorConvertBtn.textContent = 'Add Images or PDFs to Convert';
    } else if (isBusy) {
      inspectorConvertBtn.textContent = `Converting (${processingCount} active)…`;
    } else if (pendingCount > 0) {
      inspectorConvertBtn.textContent = `Convert ${pendingCount} ${pendingCount === 1 ? 'File' : 'Files'} to ${FORMAT_SPECS[options.format].label}`;
    } else if (settingsDirtySinceRun) {
      inspectorConvertBtn.textContent = `Re-convert with New Settings (${FORMAT_SPECS[options.format].label})`;
    } else {
      inspectorConvertBtn.textContent = `Re-convert ${total} ${total === 1 ? 'File' : 'Files'}`;
    }
  }

  if (batchShareBtn) {
    const showBatchShare = supportsFileShare && doneCount > 0;
    setVisible(batchShareBtn, showBatchShare);
    batchShareBtn.disabled = isSharing || doneCount === 0;
    const shareCount = Math.min(doneCount, 10);
    batchShareBtn.textContent = isSharing
      ? 'Opening Share…'
      : doneCount > 1
        ? `Share / Save (${shareCount})`
        : 'Share / Save';
  }

  const zipDisabled = doneCount === 0 || isZipping;
  if (batchZipBtn) {
    batchZipBtn.disabled = zipDisabled;
    batchZipBtn.textContent = isZipping ? zipProgressLabel : 'Download ZIP';
  }
  if (inspectorZipBtn) {
    inspectorZipBtn.disabled = zipDisabled;
    inspectorZipBtn.textContent = isZipping
      ? zipProgressLabel
      : doneCount > 0
        ? `Download All (.zip · ${doneCount})`
        : 'Download All (.zip)';
  }

  const showBookStudio = total >= 1;
  const bookDisabled = total === 0 || isBusy;
  if (batchBookBtn) {
    setVisible(batchBookBtn, showBookStudio);
    batchBookBtn.disabled = bookDisabled;
    batchBookBtn.textContent = 'Create Book / Merge';
  }
  if (inspectorBookBtn) {
    setVisible(inspectorBookBtn, showBookStudio);
    inspectorBookBtn.disabled = bookDisabled;
    inspectorBookBtn.textContent =
      total > 1 ? `Create Book / Merge (${total} Pages)` : 'Create Book / Merge';
  }

  if (batchClearBtn) {
    batchClearBtn.disabled = total === 0;
  }

  syncGuideRuntime();
}

// ---- Queue Row Rendering & Granular Patching ----

function buildExifBadgeHtml(item: FileItem): string {
  if (item.detectedFormat === 'pdf') {
    if (item.pdfPage && item.pdfTotalPages && item.pdfTotalPages > 1) {
      return `<span class="badge mono">p.${item.pdfPage}/${item.pdfTotalPages}</span>`;
    }
    return '<span class="badge">Document</span>';
  }
  if (item.exif.hasExif) {
    const details = [
      item.exif.make,
      item.exif.model,
      item.exif.dateTime,
      item.exif.exifBytes ? formatBytes(item.exif.exifBytes) : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    const titleAttr = details ? ` title="${escapeHtml(details)}"` : '';
    const label = item.exif.hasGps ? 'EXIF · GPS' : 'EXIF';
    return `<span class="badge badge-exif"${titleAttr}>${label}</span>`;
  }
  return '<span class="badge">Clean</span>';
}

function buildMetaHtml(item: FileItem): string {
  const parts: string[] = [];

  if (item.width && item.height) {
    const mp = (item.width * item.height) / 1_000_000;
    const mpText = mp >= 0.1 ? ` (${mp.toFixed(1)} MP)` : '';
    if (
      item.status === 'done' &&
      item.outputWidth &&
      item.outputHeight &&
      (item.outputWidth !== item.width || item.outputHeight !== item.height)
    ) {
      parts.push(
        `<span class="mono">${item.width}×${item.height} → ${item.outputWidth}×${item.outputHeight}</span>`,
      );
    } else {
      parts.push(`<span class="mono">${item.width}×${item.height}${mpText}</span>`);
    }
  }

  if (item.status === 'done' && item.outputSize !== undefined) {
    parts.push(
      `<span class="mono">${formatBytes(item.size)} → <strong>${formatBytes(item.outputSize)}</strong></span>`,
    );
  } else {
    parts.push(`<span class="mono">${formatBytes(item.size)}</span>`);
  }

  if (item.status === 'done') {
    if (item.durationMs !== undefined) {
      parts.push(`<span class="mono">${Math.round(item.durationMs)} ms</span>`);
    }
    if (item.codecUsed) {
      parts.push(`<span>${escapeHtml(item.codecUsed)}</span>`);
    }
    if (item.exif.hasExif && item.metadataStripped !== undefined) {
      parts.push(
        `<span>${item.metadataStripped ? 'EXIF stripped' : 'EXIF preserved'}</span>`,
      );
    }
  } else if (item.status === 'queued') {
    const estMb = workerPool.estimateWorkingMemoryMB(item);
    parts.push(`<span>Queued · ~${estMb} MB RAM</span>`);
  }

  return parts.join('<span class="sep" aria-hidden="true">·</span>');
}

function buildSavingsBadgeHtml(item: FileItem): string {
  if (item.status !== 'done' || item.outputSize === undefined || item.size <= 0) return '';
  const pct = ((item.size - item.outputSize) / item.size) * 100;
  if (pct >= 0.5) {
    return `<span class="badge badge-savings mono">-${Math.round(pct)}%</span>`;
  }
  if (pct <= -0.5) {
    return `<span class="badge mono">+${Math.round(Math.abs(pct))}%</span>`;
  }
  return '<span class="badge mono">0%</span>';
}

function buildRowInnerHtml(item: FileItem, index = 0, total = items.length): string {
  const thumbStyle = item.rotation !== 0 ? ` style="transform: rotate(${item.rotation}deg)"` : '';
  const thumbHtml = item.thumbUrl
    ? `<img src="${item.thumbUrl}" alt="${escapeHtml(item.name)}" loading="lazy"${thumbStyle} />`
    : `<span class="mono">${escapeHtml(formatCode(item.detectedFormat))}</span>`;

  const rotationBadgeHtml =
    item.rotation !== 0 ? `<span class="badge badge-rotate mono">${item.rotation}°</span>` : '';

  const statusExtras =
    item.status === 'processing'
      ? `
        <div class="item-progress-wrap">
          <div class="item-progress-track">
            <div class="item-progress-fill" style="width: ${Math.max(2, Math.min(100, item.progress))}%;"></div>
          </div>
          <span class="item-stage mono">${escapeHtml(item.stage)} · ${Math.round(item.progress)}%</span>
        </div>
      `
      : item.status === 'error'
        ? `<div class="item-error-msg">${escapeHtml(item.error || 'Conversion failed.')}</div>`
        : '';

  const isProcessing = item.status === 'processing';
  const isDone = item.status === 'done' && Boolean(item.storageKey);
  const compareLabel = item.outputMime === 'application/pdf' ? 'Preview' : 'Compare';
  const isFirst = index <= 0;
  const isLast = index >= total - 1;

  return `
    <div class="item-thumb">${thumbHtml}</div>
    <div class="item-body">
      <div class="item-top">
        <span class="item-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
        <span class="badge mono">${escapeHtml(formatCode(item.detectedFormat))}</span>
        ${rotationBadgeHtml}
        ${item.isBigFile ? '<span class="badge badge-big">Big File</span>' : ''}
        ${buildExifBadgeHtml(item)}
        ${buildSavingsBadgeHtml(item)}
        ${item.status === 'error' ? '<span class="badge badge-error">Error</span>' : ''}
      </div>
      <div class="item-meta">${buildMetaHtml(item)}</div>
      ${statusExtras}
    </div>
    <div class="item-actions">
      <div class="item-order-controls" role="group" aria-label="Order and rotation">
        <button type="button" class="btn btn-ghost btn-icon-sm" data-action="move-up" ${isFirst ? 'disabled' : ''} title="Move page up" aria-label="Move ${escapeHtml(item.name)} up">↑</button>
        <button type="button" class="btn btn-ghost btn-icon-sm" data-action="move-down" ${isLast ? 'disabled' : ''} title="Move page down" aria-label="Move ${escapeHtml(item.name)} down">↓</button>
        <button type="button" class="btn btn-ghost btn-icon-sm" data-action="rotate" ${isProcessing ? 'disabled' : ''} title="Rotate 90° clockwise" aria-label="Rotate ${escapeHtml(item.name)} 90°">↻</button>
      </div>
      <button type="button" class="btn btn-ghost btn-sm" data-action="scan" ${isProcessing ? 'disabled' : ''} title="Document Scanner: deskew &amp; enhance">Scan</button>
      ${
        isDone
          ? `<button type="button" class="btn btn-ghost btn-sm" data-action="compare">${compareLabel}</button>
             ${
               supportsFileShare
                 ? '<button type="button" class="btn btn-mint btn-sm" data-action="share">Share / Save</button>'
                 : ''
             }
             <button type="button" class="btn ${supportsFileShare ? 'btn-dark' : 'btn-mint'} btn-sm" data-action="download">Download</button>`
          : ''
      }
      <button type="button" class="btn btn-ghost btn-sm" data-action="rerun" ${isProcessing ? 'disabled' : ''}>
        Re-run
      </button>
      <button type="button" class="btn btn-danger-ghost btn-sm" data-action="remove" aria-label="Remove ${escapeHtml(item.name)}">
        Remove
      </button>
    </div>
  `;
}

function syncQueueRowOrderControls(): void {
  const rows = document.querySelectorAll<HTMLLIElement>('#queue-list li.queue-item');
  const total = rows.length;
  rows.forEach((li, idx) => {
    const upBtn = li.querySelector<HTMLButtonElement>('button[data-action="move-up"]');
    const downBtn = li.querySelector<HTMLButtonElement>('button[data-action="move-down"]');
    if (upBtn) upBtn.disabled = idx === 0;
    if (downBtn) downBtn.disabled = idx >= total - 1;
  });
}

function renderQueueList(): void {
  const list = document.getElementById('queue-list');
  if (!list) return;
  const fragment = document.createDocumentFragment();
  const total = items.length;
  items.forEach((item, idx) => {
    const li = document.createElement('li');
    li.className = 'queue-item';
    li.dataset.id = item.id;
    li.draggable = true;
    li.innerHTML = buildRowInnerHtml(item, idx, total);
    fragment.appendChild(li);
  });
  list.replaceChildren(fragment);
}

function appendQueueRow(item: FileItem): void {
  const list = document.getElementById('queue-list');
  if (!list) return;
  const li = document.createElement('li');
  li.className = 'queue-item';
  li.dataset.id = item.id;
  li.draggable = true;
  const idx = items.indexOf(item);
  li.innerHTML = buildRowInnerHtml(item, idx >= 0 ? idx : items.length - 1, items.length);
  list.appendChild(li);
  syncQueueRowOrderControls();
}

function updateQueueRow(item: FileItem): void {
  const li = document.querySelector<HTMLLIElement>(`#queue-list li[data-id="${item.id}"]`);
  if (!li) return;
  const idx = items.indexOf(item);
  li.innerHTML = buildRowInnerHtml(item, idx >= 0 ? idx : 0, items.length);
}

function patchQueueRowProgress(item: FileItem): void {
  const li = document.querySelector<HTMLLIElement>(`#queue-list li[data-id="${item.id}"]`);
  if (!li) return;
  const fill = li.querySelector<HTMLElement>('.item-progress-fill');
  const stageEl = li.querySelector<HTMLElement>('.item-stage');
  if (fill && stageEl) {
    fill.style.width = `${Math.max(2, Math.min(100, item.progress))}%`;
    stageEl.textContent = `${item.stage} · ${Math.round(item.progress)}%`;
  } else {
    const idx = items.indexOf(item);
    li.innerHTML = buildRowInnerHtml(item, idx >= 0 ? idx : 0, items.length);
  }
}

function patchQueueRowThumb(item: FileItem): void {
  if (!item.thumbUrl) return;
  const li = document.querySelector<HTMLLIElement>(`#queue-list li[data-id="${item.id}"]`);
  const thumbBox = li?.querySelector<HTMLElement>('.item-thumb');
  if (!thumbBox) return;
  const img = document.createElement('img');
  img.src = item.thumbUrl;
  img.alt = item.name;
  img.loading = 'lazy';
  if (item.rotation !== 0) {
    img.style.transform = `rotate(${item.rotation}deg)`;
  }
  thumbBox.replaceChildren(img);
}

const completionPulseTimers = new Map<string, number>();

function clearCompletionPulse(id?: string): void {
  if (id !== undefined) {
    const timer = completionPulseTimers.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      completionPulseTimers.delete(id);
    }
    return;
  }
  for (const timer of completionPulseTimers.values()) {
    window.clearTimeout(timer);
  }
  completionPulseTimers.clear();
}

function pulseQueueRowCompleted(id: string): void {
  clearCompletionPulse(id);
  const li = document.querySelector<HTMLLIElement>(`#queue-list li.queue-item[data-id="${id}"]`);
  if (!li) return;
  li.classList.remove('just-completed');
  void li.offsetWidth;
  li.classList.add('just-completed');
  const timer = window.setTimeout(() => {
    completionPulseTimers.delete(id);
    const currentLi = document.querySelector<HTMLLIElement>(
      `#queue-list li.queue-item[data-id="${id}"]`,
    );
    currentLi?.classList.remove('just-completed');
  }, 900);
  completionPulseTimers.set(id, timer);
}

// ---- Queue Ordering & Rotation ----

function reorderQueueItem(fromIdx: number, toIdx: number): void {
  if (
    fromIdx < 0 ||
    toIdx < 0 ||
    fromIdx >= items.length ||
    toIdx >= items.length ||
    fromIdx === toIdx
  ) {
    return;
  }
  const [moved] = items.splice(fromIdx, 1);
  items.splice(toIdx, 0, moved);
  renderQueueList();
}

function rotateQueueItem(id: string): void {
  const item = items.find((i) => i.id === id);
  if (!item || item.status === 'processing') return;
  item.rotation = ((item.rotation + 90) % 360) as RotationDegrees;
  if (item.status === 'done') {
    settingsDirtySinceRun = true;
  }
  updateQueueRow(item);
  updateBatchAndCtaState();
}

function sortQueueNatural(): void {
  if (items.length < 2) return;
  items.sort((a, b) => NATURAL_COLLATOR.compare(a.name, b.name));
  renderQueueList();
  showToast('Sorted queue naturally (1→9).', 2000);
}

function reverseQueueOrder(): void {
  if (items.length < 2) return;
  items.reverse();
  renderQueueList();
  showToast('Reversed queue order.', 2000);
}

// ---- Core Workflows ----

async function addFiles(rawFiles: File[]): Promise<void> {
  if (rawFiles.length === 0) return;

  let addedCount = 0;
  let skippedCount = 0;
  let pdfPagesAdded = 0;

  for (const file of rawFiles) {
    if (file.size === 0 || file.name.startsWith('.')) {
      skippedCount++;
      continue;
    }

    const header = await inspectImageHeader(file);

    // Handle PDF document inputs (expand multi-page PDFs into individual queue items)
    if (header.format === 'pdf') {
      try {
        const pdfInfo = await inspectPdfFile(file);
        const totalPages = pdfInfo.pageCount;
        const baseName = stripExtension(file.name || 'document.pdf');
        const padWidth = String(totalPages).length;

        for (const pageMeta of pdfInfo.pages) {
          const estPxW = Math.round((pageMeta.widthPt * options.pdfDpi) / 72);
          const estPxH = Math.round((pageMeta.heightPt * options.pdfDpi) / 72);
          const pageLabel =
            totalPages > 1
              ? `${baseName}-p${String(pageMeta.pageNumber).padStart(padWidth, '0')}.pdf`
              : file.name || 'document.pdf';

          const isBigFile =
            file.size > 20 * 1024 * 1024 || estPxW * estPxH > 20_000_000;

          const item: FileItem = {
            id: generateId(),
            file,
            name: pageLabel,
            size: Math.max(1, Math.round(file.size / totalPages)),
            detectedFormat: 'pdf',
            width: estPxW,
            height: estPxH,
            rotation: 0,
            exif: { hasExif: false },
            status: 'queued',
            stage: 'Queued',
            progress: 0,
            isBigFile,
            pdfPage: pageMeta.pageNumber,
            pdfTotalPages: totalPages,
          };

          items.push(item);
          appendQueueRow(item);
          addedCount++;
          pdfPagesAdded++;

          // Generate lightweight thumbnails for the first 12 pages to keep huge PDFs fast
          if (pageMeta.pageNumber <= 12) {
            void createPdfPageThumbnail(file, pageMeta.pageNumber).then((url) => {
              if (!url) return;
              const stillPresent = items.find((x) => x.id === item.id);
              if (!stillPresent) {
                URL.revokeObjectURL(url);
                return;
              }
              if (stillPresent.thumbUrl) {
                URL.revokeObjectURL(stillPresent.thumbUrl);
              }
              stillPresent.thumbUrl = url;
              patchQueueRowThumb(stillPresent);
            });
          }
        }
      } catch (err) {
        showToast(
          `Could not read PDF "${file.name}": ${err instanceof Error ? err.message : String(err)}`,
        );
        skippedCount++;
      }
      continue;
    }

    const exif = await inspectExifMetadata(file);

    if (header.format === 'unknown' && !file.type.startsWith('image/')) {
      skippedCount++;
      continue;
    }

    const megapixels =
      header.width && header.height ? header.width * header.height : 0;
    const isBigFile = file.size > 20 * 1024 * 1024 || megapixels > 20_000_000;

    const item: FileItem = {
      id: generateId(),
      file,
      name: file.name || `pasted-image.${header.format === 'unknown' ? 'png' : header.format}`,
      size: file.size,
      detectedFormat: header.format,
      width: header.width,
      height: header.height,
      rotation: 0,
      exif,
      status: 'queued',
      stage: 'Queued',
      progress: 0,
      isBigFile,
    };

    items.push(item);
    appendQueueRow(item);
    addedCount++;

    // Generate memory-safe thumbnail asynchronously
    void createSafeThumbnail(file, header.format).then((url) => {
      if (!url) return;
      const stillPresent = items.find((x) => x.id === item.id);
      if (!stillPresent) {
        URL.revokeObjectURL(url);
        return;
      }
      if (stillPresent.thumbUrl) {
        URL.revokeObjectURL(stillPresent.thumbUrl);
      }
      stillPresent.thumbUrl = url;
      patchQueueRowThumb(stillPresent);
    });
  }

  updateWorkspaceVisibility();

  if (pdfPagesAdded > 0 && addedCount === pdfPagesAdded) {
    showToast(
      `Loaded ${pdfPagesAdded} PDF ${pdfPagesAdded === 1 ? 'page' : 'pages'} — ready to convert.`,
    );
  } else if (addedCount > 0 && skippedCount > 0) {
    showToast(
      `Added ${addedCount} ${addedCount === 1 ? 'file' : 'files'} (skipped ${skippedCount} unsupported files).`,
    );
  } else if (addedCount === 0 && skippedCount > 0) {
    showToast('No supported image or PDF files found in selection.');
  }
}

async function convertSingleItem(item: FileItem, runOptions: ConversionOptions): Promise<void> {
  if (!items.some((x) => x.id === item.id)) return;

  item.status = 'processing';
  item.stage = 'Waiting for worker slot';
  item.progress = 3;
  item.error = undefined;
  updateQueueRow(item);
  updateTelemetryBar();
  updateBatchAndCtaState();

  try {
    const result = await workerPool.enqueue(item, runOptions, (stage, progress) => {
      if (!items.some((x) => x.id === item.id)) return;
      item.stage = stage;
      item.progress = progress;
      patchQueueRowProgress(item);
    });

    if (!items.some((x) => x.id === item.id)) return;

    const outputName = `${stripExtension(item.name)}.${result.outputExt}`;
    const newStorageKey = `${item.id}.${result.outputExt}`;
    if (item.storageKey && item.storageKey !== newStorageKey) {
      await outputStorage.remove(item.storageKey);
    }

    const byteLength = result.outputBuffer.byteLength;
    await outputStorage.save(newStorageKey, result.outputBuffer, result.outputMime);

    if (!items.some((x) => x.id === item.id)) {
      await outputStorage.remove(newStorageKey);
      return;
    }

    item.status = 'done';
    item.stage = 'Done';
    item.progress = 100;
    item.outputName = outputName;
    item.outputMime = result.outputMime;
    item.outputSize = byteLength;
    item.outputWidth = result.width;
    item.outputHeight = result.height;
    item.width = item.width ?? result.sourceWidth;
    item.height = item.height ?? result.sourceHeight;
    item.durationMs = result.durationMs;
    item.codecUsed = result.codecUsed;
    item.storageKey = newStorageKey;
    item.metadataStripped = result.metadataStripped;
    item.isBigFile =
      item.isBigFile || result.sourceWidth * result.sourceHeight > 20_000_000;

    updateQueueRow(item);
    pulseQueueRowCompleted(item.id);
    triggerHaptic([12, 35, 16]);
    updateTelemetryBar();
    updateBatchAndCtaState();

    // Generate thumbnail from converted output if original wasn't natively previewable (HEIC/TIFF/JXL/60MB+)
    if (!item.thumbUrl) {
      const outBlob = await outputStorage.readBlob(newStorageKey, result.outputMime);
      if (outBlob) {
        const thumb = await createThumbnailFromBlob(outBlob);
        if (thumb) {
          if (items.some((x) => x.id === item.id)) {
            item.thumbUrl = thumb;
            patchQueueRowThumb(item);
          } else {
            URL.revokeObjectURL(thumb);
          }
        }
      }
    }
  } catch (err) {
    if (!items.some((x) => x.id === item.id)) return;
    item.status = 'error';
    item.stage = 'Failed';
    item.progress = 0;
    item.error = err instanceof Error ? err.message : String(err);
    updateQueueRow(item);
    updateTelemetryBar();
    updateBatchAndCtaState();
  }
}

async function convertBatch(): Promise<void> {
  if (items.length === 0) return;

  const pending = items.filter((i) => i.status === 'queued' || i.status === 'error');
  const targets =
    pending.length > 0
      ? pending
      : items.filter((i) => i.status !== 'processing');

  if (targets.length === 0) return;

  settingsDirtySinceRun = false;
  const runOptions: ConversionOptions = {
    ...options,
    icoSizes: [...options.icoSizes],
  };

  await Promise.all(targets.map((item) => convertSingleItem(item, runOptions)));

  const doneCount = targets.filter((t) => t.status === 'done').length;
  const errCount = targets.filter((t) => t.status === 'error').length;
  if (doneCount > 0 && errCount === 0) {
    showToast(
      `Converted ${doneCount} ${doneCount === 1 ? 'file' : 'files'} to ${FORMAT_SPECS[runOptions.format].label}.`,
    );
  } else if (errCount > 0) {
    showToast(`Finished batch: ${doneCount} converted, ${errCount} failed.`);
  }
}

async function handleDownloadItem(item: FileItem): Promise<void> {
  if (!item.storageKey || !item.outputName) return;
  const blob = await outputStorage.readBlob(item.storageKey, item.outputMime ?? '');
  if (!blob) {
    showToast('Converted file could not be read from staging storage.');
    return;
  }
  triggerDownload(blob, item.outputName);
}

async function handleShareItem(item: FileItem): Promise<void> {
  if (!item.storageKey || !item.outputName) return;
  const blob = await outputStorage.readBlob(item.storageKey, item.outputMime ?? '');
  if (!blob) {
    showToast('Converted file could not be read from staging storage.');
    return;
  }

  const file = new File([blob], item.outputName, {
    type: item.outputMime || blob.type || 'application/octet-stream',
  });

  if (!canShareFiles([file])) {
    triggerDownload(blob, item.outputName);
    showToast('Direct share unsupported for this file — downloaded instead.');
    return;
  }

  try {
    await navigator.share({
      files: [file],
      title: item.outputName,
    });
  } catch (err) {
    if (isAbortError(err)) return;
    showToast(err instanceof Error ? err.message : 'Unable to share file.');
  }
}

async function handleBatchShare(): Promise<void> {
  if (isSharing) return;
  const doneItems = items.filter((i) => i.status === 'done' && i.storageKey && i.outputName);
  if (doneItems.length === 0) return;

  const selected = doneItems.slice(0, 10);
  isSharing = true;
  updateBatchAndCtaState();

  try {
    const files: File[] = [];
    for (const item of selected) {
      if (!item.storageKey || !item.outputName) continue;
      const blob = await outputStorage.readBlob(item.storageKey, item.outputMime ?? '');
      if (blob) {
        files.push(
          new File([blob], item.outputName, {
            type: item.outputMime || blob.type || 'application/octet-stream',
          }),
        );
      }
    }

    if (files.length === 0) {
      showToast('Converted files could not be read from staging storage.');
      return;
    }

    if (!canShareFiles(files)) {
      showToast('This browser cannot share these file types directly — use Download ZIP.');
      return;
    }

    if (doneItems.length > 10) {
      showToast(`Sharing first 10 of ${doneItems.length} files (use Download ZIP for all).`);
    }

    await navigator.share({
      files,
      title: files.length === 1 ? files[0].name : `${files.length} PixelForge files`,
    });
  } catch (err) {
    if (isAbortError(err)) return;
    showToast(err instanceof Error ? err.message : 'Unable to share files.');
  } finally {
    isSharing = false;
    updateBatchAndCtaState();
  }
}

async function handleCompareItem(item: FileItem): Promise<void> {
  if (!item.storageKey) return;
  const blob = await outputStorage.readBlob(item.storageKey, item.outputMime ?? '');
  if (!blob) {
    showToast('Converted file could not be loaded for comparison.');
    return;
  }
  openCompareModal(item, blob);
}

function handleScanItem(item: FileItem): void {
  if (item.status === 'processing' || !scannerController) return;
  navigateTo({ view: 'scanner' });
  void scannerController.openQueueItemFocus(item, ({ file, width, height, filter }) => {
    const target = items.find((i) => i.id === item.id);
    if (!target) {
      navigateTo({ view: 'converter' });
      return;
    }

    clearCompletionPulse(target.id);
    if (target.storageKey) {
      void outputStorage.remove(target.storageKey);
    }

    target.file = file;
    target.name = file.name;
    target.size = file.size;
    target.detectedFormat = file.type === 'image/png' ? 'png' : 'jpeg';
    target.width = width;
    target.height = height;
    target.rotation = 0;
    target.exif = { hasExif: false };
    target.isBigFile = file.size > 20 * 1024 * 1024 || width * height > 20_000_000;
    target.status = 'queued';
    target.stage = 'Scanned · Ready';
    target.progress = 0;
    target.storageKey = undefined;
    target.outputName = undefined;
    target.outputMime = undefined;
    target.outputSize = undefined;
    target.outputWidth = undefined;
    target.outputHeight = undefined;
    target.durationMs = undefined;
    target.codecUsed = undefined;
    target.metadataStripped = undefined;
    target.error = undefined;
    target.pdfPage = undefined;
    target.pdfTotalPages = undefined;

    updateQueueRow(target);
    updateBatchAndCtaState();
    navigateTo({ view: 'converter' });

    void createSafeThumbnail(file, target.detectedFormat).then((url) => {
      if (!url) return;
      const stillPresent = items.find((x) => x.id === target.id);
      if (!stillPresent) {
        URL.revokeObjectURL(url);
        return;
      }
      if (stillPresent.thumbUrl) {
        URL.revokeObjectURL(stillPresent.thumbUrl);
      }
      stillPresent.thumbUrl = url;
      patchQueueRowThumb(stillPresent);
    });

    showToast(
      `Saved ${SCAN_FILTER_META[filter].label} scan (${width} × ${height} px) back to queue.`,
    );
  });
}

function handleRemoveItem(id: string): void {
  const idx = items.findIndex((i) => i.id === id);
  if (idx === -1) return;
  const [removed] = items.splice(idx, 1);

  clearCompletionPulse(id);
  workerPool.cancelQueued(id);
  if (removed.thumbUrl) {
    URL.revokeObjectURL(removed.thumbUrl);
  }
  if (removed.storageKey) {
    void outputStorage.remove(removed.storageKey);
  }

  const li = document.querySelector(`#queue-list li[data-id="${id}"]`);
  li?.remove();
  syncQueueRowOrderControls();
  updateWorkspaceVisibility();
}

function handleClearAll(): void {
  clearCompletionPulse();
  workerPool.cancelQueued();
  for (const item of items) {
    if (item.thumbUrl) {
      URL.revokeObjectURL(item.thumbUrl);
    }
  }
  items = [];
  settingsDirtySinceRun = false;
  void outputStorage.clearAll();

  const list = document.getElementById('queue-list');
  if (list) list.replaceChildren();
  updateWorkspaceVisibility();
  showToast('Queue cleared and staged outputs freed.');
}

async function handleDownloadZip(): Promise<void> {
  if (isZipping) return;
  const readyCount = items.filter((i) => i.status === 'done' && i.storageKey).length;
  if (readyCount === 0) return;

  isZipping = true;
  zipProgressLabel = `Zipping 0/${readyCount}…`;
  updateBatchAndCtaState();

  try {
    const zipBlob = await createStreamingZip(items, (completed, total) => {
      zipProgressLabel = `Zipping ${completed}/${total}…`;
      updateBatchAndCtaState();
    });
    const stamp = new Date().toISOString().slice(0, 10);
    triggerDownload(zipBlob, `pixelforge-batch-${stamp}.zip`);
    showToast(`Exported ZIP (${formatBytes(zipBlob.size)}) with ${readyCount} files.`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'ZIP export failed.');
  } finally {
    isZipping = false;
    zipProgressLabel = '';
    updateBatchAndCtaState();
  }
}

function handleOpenBookStudio(): void {
  if (items.length === 0) return;
  openBookModal({
    getItems: () => items,
    onReorder: (fromIdx, toIdx) => reorderQueueItem(fromIdx, toIdx),
    onRotate: (id) => rotateQueueItem(id),
    onRemove: (id) => handleRemoveItem(id),
    onSortNatural: () => sortQueueNatural(),
    onReverse: () => reverseQueueOrder(),
    workerPool,
    conversionOptions: {
      ...options,
      icoSizes: [...options.icoSizes],
    },
    supportsFileShare,
    onToast: (msg) => showToast(msg),
    onHaptic: (pattern) => triggerHaptic(pattern),
  });
}

async function handleGenerateSample(preset: 'studio' | 'big-6k'): Promise<void> {
  if (generatingSample !== null) return;
  generatingSample = preset;
  updateBatchAndCtaState();

  try {
    const file = await generateSampleImage(preset);
    await addFiles([file]);
    if (currentRoute.view === 'guide') {
      navigateTo({ view: 'converter' });
    }
    showToast(
      preset === 'big-6k'
        ? `Generated 6K stress sample (${formatBytes(file.size)}) locally.`
        : `Generated HD studio calibration sample (${formatBytes(file.size)}).`,
    );
  } catch (err) {
    showToast(err instanceof Error ? err.message : 'Failed to generate sample image.');
  } finally {
    generatingSample = null;
    updateBatchAndCtaState();
  }
}

function syncPresetFormControls(): void {
  const qualityInput = document.getElementById('opt-quality') as HTMLInputElement | null;
  if (qualityInput) qualityInput.value = String(options.quality);

  const effortInput = document.getElementById('opt-effort') as HTMLInputElement | null;
  if (effortInput) effortInput.value = String(options.effort);

  const losslessInput = document.getElementById('opt-lossless') as HTMLInputElement | null;
  if (losslessInput) losslessInput.checked = options.lossless;

  const mozjpegInput = document.getElementById('opt-mozjpeg') as HTMLInputElement | null;
  if (mozjpegInput) mozjpegInput.checked = options.useMozJpeg;

  const pdfPageSelect = document.getElementById('opt-pdf-page-size') as HTMLSelectElement | null;
  if (pdfPageSelect) pdfPageSelect.value = options.pdfPageSize;

  const maxWidthInput = document.getElementById('opt-max-width') as HTMLInputElement | null;
  if (maxWidthInput) maxWidthInput.value = String(options.maxWidth);

  const maxHeightInput = document.getElementById('opt-max-height') as HTMLInputElement | null;
  if (maxHeightInput) maxHeightInput.value = String(options.maxHeight);

  const stripMetaInput = document.getElementById('opt-strip-metadata') as HTMLInputElement | null;
  if (stripMetaInput) stripMetaInput.checked = options.stripMetadata;
}

function applyPhonePreset(preset: PhonePreset): void {
  Object.assign(options, preset.patch);
  syncPresetFormControls();
  markSettingsChanged();
  showToast(`Preset applied: ${preset.label}`);
}

function markSettingsChanged(): void {
  if (items.some((i) => i.status === 'done')) {
    settingsDirtySinceRun = true;
  }
  syncInspectorUI();
}

// ---- Event Binding ----

function bindEvents(): void {
  const dropzone = document.getElementById('dropzone');
  const photosInput = document.getElementById('photos-input') as HTMLInputElement | null;
  const cameraInput = document.getElementById('camera-input') as HTMLInputElement | null;
  const fileInput = document.getElementById('file-input') as HTMLInputElement | null;
  const folderInput = document.getElementById('folder-input') as HTMLInputElement | null;

  document.getElementById('pick-photos-btn')?.addEventListener('click', () => {
    photosInput?.click();
  });

  document.getElementById('take-photo-btn')?.addEventListener('click', () => {
    cameraInput?.click();
  });

  document.getElementById('pick-files-btn')?.addEventListener('click', () => {
    fileInput?.click();
  });

  document.getElementById('pick-folder-btn')?.addEventListener('click', () => {
    folderInput?.click();
  });

  document.getElementById('dropzone-scan-btn')?.addEventListener('click', () => {
    navigateTo({ view: 'scanner' });
  });

  photosInput?.addEventListener('change', () => {
    if (photosInput.files && photosInput.files.length > 0) {
      void addFiles(Array.from(photosInput.files));
      photosInput.value = '';
    }
  });

  cameraInput?.addEventListener('change', () => {
    if (cameraInput.files && cameraInput.files.length > 0) {
      void addFiles(Array.from(cameraInput.files));
      cameraInput.value = '';
    }
  });

  fileInput?.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      void addFiles(Array.from(fileInput.files));
      fileInput.value = '';
    }
  });

  folderInput?.addEventListener('change', () => {
    if (folderInput.files && folderInput.files.length > 0) {
      void addFiles(Array.from(folderInput.files));
      folderInput.value = '';
    }
  });

  // Drag-and-drop on dropzone + prevent accidental browser file navigation on window
  let dragDepth = 0;
  dropzone?.addEventListener('dragenter', (e) => {
    if (draggedQueueId) return;
    e.preventDefault();
    dragDepth++;
    dropzone.classList.add('drag-active');
  });
  dropzone?.addEventListener('dragover', (e) => {
    if (draggedQueueId) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  dropzone?.addEventListener('dragleave', (e) => {
    if (draggedQueueId) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dropzone.classList.remove('drag-active');
    }
  });
  dropzone?.addEventListener('drop', (e) => {
    if (draggedQueueId) return;
    e.preventDefault();
    dragDepth = 0;
    dropzone.classList.remove('drag-active');
    if (!e.dataTransfer) return;
    void extractDroppedFiles(e.dataTransfer).then(async (dropped) => {
      if (dropped.length === 0) return;
      await addFiles(dropped);
      if (currentRoute.view === 'guide') navigateTo({ view: 'converter' });
    });
  });

  window.addEventListener('dragover', (e) => {
    if (draggedQueueId) return;
    e.preventDefault();
  });
  window.addEventListener('drop', (e) => {
    if (draggedQueueId) return;
    if (dropzone && e.target instanceof Node && dropzone.contains(e.target)) return;
    e.preventDefault();
    if (!e.dataTransfer) return;
    void extractDroppedFiles(e.dataTransfer).then(async (dropped) => {
      if (dropped.length === 0) return;
      if (currentRoute.view === 'scanner' && scannerController) {
        await scannerController.importFilesToSession(dropped);
      } else {
        await addFiles(dropped);
        if (currentRoute.view === 'guide') navigateTo({ view: 'converter' });
      }
    });
  });

  // Global clipboard paste (Ctrl+V / Cmd+V)
  window.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const pastedFiles: File[] = [];
    for (const item of Array.from(dt.items)) {
      if (
        item.kind === 'file' &&
        (item.type.startsWith('image/') || item.type === 'application/pdf')
      ) {
        const f = item.getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length === 0 && dt.files.length > 0) {
      for (const f of Array.from(dt.files)) {
        if (f.type.startsWith('image/') || f.type === 'application/pdf') pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      if (currentRoute.view === 'scanner' && scannerController) {
        void scannerController.importFilesToSession(pastedFiles);
      } else {
        void addFiles(pastedFiles).then(() => {
          if (currentRoute.view === 'guide') navigateTo({ view: 'converter' });
          showToast(
            `Pasted ${pastedFiles.length} ${pastedFiles.length === 1 ? 'file' : 'files'} from clipboard.`,
          );
        });
      }
    }
  });

  // Batch & Inspector action buttons
  document.getElementById('batch-convert-btn')?.addEventListener('click', () => {
    void convertBatch();
  });
  document.getElementById('inspector-convert-btn')?.addEventListener('click', () => {
    void convertBatch();
  });
  document.getElementById('batch-share-btn')?.addEventListener('click', () => {
    void handleBatchShare();
  });
  document.getElementById('batch-zip-btn')?.addEventListener('click', () => {
    void handleDownloadZip();
  });
  document.getElementById('inspector-zip-btn')?.addEventListener('click', () => {
    void handleDownloadZip();
  });
  document.getElementById('batch-book-btn')?.addEventListener('click', () => {
    handleOpenBookStudio();
  });
  document.getElementById('inspector-book-btn')?.addEventListener('click', () => {
    handleOpenBookStudio();
  });
  document.getElementById('batch-clear-btn')?.addEventListener('click', () => {
    handleClearAll();
  });

  // Queue header sort tools
  document.getElementById('queue-sort-natural-btn')?.addEventListener('click', () => {
    sortQueueNatural();
  });
  document.getElementById('queue-reverse-btn')?.addEventListener('click', () => {
    reverseQueueOrder();
  });

  // Delegated queue row actions + desktop HTML5 drag-and-drop reordering
  const queueList = document.getElementById('queue-list');
  queueList?.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-action]');
    if (!btn) return;
    const li = btn.closest<HTMLLIElement>('li.queue-item');
    const id = li?.dataset.id;
    if (!id) return;
    const idx = items.findIndex((i) => i.id === id);
    if (idx === -1) return;
    const item = items[idx];

    const action = btn.dataset.action;
    if (action === 'move-up') {
      if (idx > 0) reorderQueueItem(idx, idx - 1);
    } else if (action === 'move-down') {
      if (idx < items.length - 1) reorderQueueItem(idx, idx + 1);
    } else if (action === 'rotate') {
      rotateQueueItem(id);
    } else if (action === 'scan') {
      handleScanItem(item);
    } else if (action === 'download') {
      void handleDownloadItem(item);
    } else if (action === 'share') {
      void handleShareItem(item);
    } else if (action === 'compare') {
      void handleCompareItem(item);
    } else if (action === 'rerun') {
      const runOptions: ConversionOptions = {
        ...options,
        icoSizes: [...options.icoSizes],
      };
      void convertSingleItem(item, runOptions);
    } else if (action === 'remove') {
      handleRemoveItem(id);
    }
  });

  const clearQueueDragClasses = (): void => {
    queueList?.querySelectorAll<HTMLLIElement>('li.queue-item.drag-over, li.queue-item.dragging').forEach((row) => {
      row.classList.remove('drag-over', 'dragging');
    });
  };

  queueList?.addEventListener('dragstart', (e) => {
    const target = e.target as HTMLElement | null;
    const li = target?.closest<HTMLLIElement>('li.queue-item');
    const id = li?.dataset.id;
    if (!li || !id) return;
    draggedQueueId = id;
    li.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
    }
  });

  queueList?.addEventListener('dragover', (e) => {
    if (!draggedQueueId) return;
    const li = (e.target as HTMLElement | null)?.closest<HTMLLIElement>('li.queue-item');
    if (!li) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    queueList.querySelectorAll<HTMLLIElement>('li.queue-item.drag-over').forEach((row) => {
      if (row !== li) row.classList.remove('drag-over');
    });
    if (li.dataset.id !== draggedQueueId) {
      li.classList.add('drag-over');
    }
  });

  queueList?.addEventListener('dragleave', (e) => {
    if (!draggedQueueId) return;
    const li = (e.target as HTMLElement | null)?.closest<HTMLLIElement>('li.queue-item');
    if (!li) return;
    const related = e.relatedTarget as Node | null;
    if (!related || !li.contains(related)) {
      li.classList.remove('drag-over');
    }
  });

  queueList?.addEventListener('drop', (e) => {
    if (!draggedQueueId) return;
    e.preventDefault();
    e.stopPropagation();
    const li = (e.target as HTMLElement | null)?.closest<HTMLLIElement>('li.queue-item');
    const targetId = li?.dataset.id;
    const fromId = draggedQueueId;
    draggedQueueId = null;
    clearQueueDragClasses();
    if (!targetId || targetId === fromId) return;
    const fromIdx = items.findIndex((i) => i.id === fromId);
    const toIdx = items.findIndex((i) => i.id === targetId);
    if (fromIdx !== -1 && toIdx !== -1) {
      reorderQueueItem(fromIdx, toIdx);
    }
  });

  queueList?.addEventListener('dragend', () => {
    draggedQueueId = null;
    clearQueueDragClasses();
  });

  // Quick phone preset buttons
  for (const preset of PHONE_PRESETS) {
    document.getElementById(preset.domId)?.addEventListener('click', () => {
      applyPhonePreset(preset);
    });
  }

  // Format selector buttons
  document.querySelectorAll<HTMLButtonElement>('.format-btn[data-format]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.format as OutputFormat | undefined;
      if (!next || next === options.format) return;
      options.format = next;
      markSettingsChanged();
    });
  });

  // Quality slider
  document.getElementById('opt-quality')?.addEventListener('input', (e) => {
    options.quality = Number((e.target as HTMLInputElement).value);
    markSettingsChanged();
  });

  // Effort slider
  document.getElementById('opt-effort')?.addEventListener('input', (e) => {
    options.effort = Number((e.target as HTMLInputElement).value);
    markSettingsChanged();
  });

  // Lossless toggle
  document.getElementById('opt-lossless')?.addEventListener('change', (e) => {
    options.lossless = (e.target as HTMLInputElement).checked;
    markSettingsChanged();
  });

  // MozJPEG toggle
  document.getElementById('opt-mozjpeg')?.addEventListener('change', (e) => {
    options.useMozJpeg = (e.target as HTMLInputElement).checked;
    markSettingsChanged();
  });

  // OxiPNG toggle
  document.getElementById('opt-oxipng')?.addEventListener('change', (e) => {
    options.optimizePng = (e.target as HTMLInputElement).checked;
    markSettingsChanged();
  });

  // PDF Page Size select
  document.getElementById('opt-pdf-page-size')?.addEventListener('change', (e) => {
    options.pdfPageSize = (e.target as HTMLSelectElement).value as PdfPageSize;
    markSettingsChanged();
  });

  // PDF Input Render DPI select
  document.getElementById('opt-pdf-dpi')?.addEventListener('change', (e) => {
    options.pdfDpi = Number((e.target as HTMLSelectElement).value);
    markSettingsChanged();
  });

  // ICO size checkboxes
  document.getElementById('ico-size-grid')?.addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    if (input.type !== 'checkbox') return;
    const checked = Array.from(
      document.querySelectorAll<HTMLInputElement>('#ico-size-grid input[type="checkbox"]:checked'),
    ).map((el) => Number(el.value));

    if (checked.length === 0) {
      input.checked = true;
      showToast('Select at least one ICO resolution.');
      return;
    }
    options.icoSizes = checked;
    markSettingsChanged();
  });

  // Resize segmented buttons
  document.querySelectorAll<HTMLButtonElement>('#resize-mode-group button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.resize as ResizeMode | undefined;
      if (!mode || mode === options.resizeMode) return;
      options.resizeMode = mode;
      markSettingsChanged();
    });
  });

  // Max width / height inputs
  document.getElementById('opt-max-width')?.addEventListener('input', (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    if (!Number.isNaN(val) && val > 0) {
      options.maxWidth = Math.min(16384, val);
      markSettingsChanged();
    }
  });
  document.getElementById('opt-max-height')?.addEventListener('input', (e) => {
    const val = parseInt((e.target as HTMLInputElement).value, 10);
    if (!Number.isNaN(val) && val > 0) {
      options.maxHeight = Math.min(16384, val);
      markSettingsChanged();
    }
  });

  // Fit strategy
  document.getElementById('opt-fit-strategy')?.addEventListener('change', (e) => {
    options.fitStrategy = (e.target as HTMLSelectElement).value as FitStrategy;
    markSettingsChanged();
  });

  // Scale % slider
  document.getElementById('opt-scale-percent')?.addEventListener('input', (e) => {
    options.scalePercent = Number((e.target as HTMLInputElement).value);
    markSettingsChanged();
  });

  // Matte color picker
  document.getElementById('opt-matte-color')?.addEventListener('input', (e) => {
    options.matteColor = (e.target as HTMLInputElement).value;
    markSettingsChanged();
  });

  // Strip EXIF toggle
  document.getElementById('opt-strip-metadata')?.addEventListener('change', (e) => {
    options.stripMetadata = (e.target as HTMLInputElement).checked;
    markSettingsChanged();
  });

  // Parallel Workers slider (live updates worker pool)
  document.getElementById('engine-workers')?.addEventListener('input', (e) => {
    engineSettings.maxWorkers = Number((e.target as HTMLInputElement).value);
    workerPool.updateSettings(engineSettings);
    syncInspectorUI();
    updateRuntimeChips();
  });

  // Memory Budget select (live updates worker pool & accordion summary)
  document.getElementById('engine-memory')?.addEventListener('change', (e) => {
    engineSettings.memoryBudgetMB = Number((e.target as HTMLSelectElement).value);
    workerPool.updateSettings(engineSettings);
    syncInspectorUI();
    updateTelemetryBar();
  });

  // Topbar Brand (return to Converter when viewing Guide)
  document.getElementById('brand-home-btn')?.addEventListener('click', () => {
    setMobileMenuOpen(false);
    if (currentRoute.view !== 'converter') {
      navigateTo({ view: 'converter' });
    }
  });

  // Desktop Scanner toggle button
  document.getElementById('scanner-nav-btn')?.addEventListener('click', () => {
    if (currentRoute.view === 'scanner') {
      navigateTo({ view: 'converter' });
    } else {
      navigateTo({ view: 'scanner' });
    }
  });

  // Desktop Guide toggle button
  document.getElementById('guide-toggle-btn')?.addEventListener('click', () => {
    if (currentRoute.view === 'guide') {
      navigateTo({ view: 'converter' });
    } else {
      navigateTo({ view: 'guide', tab: 'overview' });
    }
  });

  // Appearance controls (Desktop Theme cycle + Liquid Glass toggle)
  document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
    cycleThemePreference();
  });

  document.getElementById('glass-toggle-btn')?.addEventListener('click', () => {
    toggleGlassMode();
  });

  // Desktop PWA Install button
  document.getElementById('install-pwa-btn')?.addEventListener('click', () => {
    void handleInstallAction();
  });

  // Mobile Menu button & Frosted Liquid Glass Popover
  const mobileMenuBtn = document.getElementById('mobile-menu-btn') as HTMLButtonElement | null;
  const mobilePopover = document.getElementById('mobile-nav-popover');

  const getVisiblePopoverItems = (): HTMLButtonElement[] => {
    if (!mobilePopover) return [];
    return Array.from(
      mobilePopover.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
    ).filter((btn) => btn.style.display !== 'none' && !btn.hidden);
  };

  mobileMenuBtn?.addEventListener('click', () => {
    setMobileMenuOpen(!mobileMenuOpen);
  });

  mobileMenuBtn?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!mobileMenuOpen) setMobileMenuOpen(true);
      getVisiblePopoverItems()[0]?.focus();
    }
  });

  mobilePopover?.addEventListener('keydown', (e) => {
    if (
      e.key !== 'ArrowDown' &&
      e.key !== 'ArrowUp' &&
      e.key !== 'Home' &&
      e.key !== 'End'
    ) {
      return;
    }
    const visibleItems = getVisiblePopoverItems();
    if (visibleItems.length === 0) return;
    e.preventDefault();
    const currentIdx = visibleItems.findIndex((el) => el === document.activeElement);
    let nextIdx = 0;
    if (e.key === 'ArrowDown') nextIdx = (currentIdx + 1) % visibleItems.length;
    else if (e.key === 'ArrowUp')
      nextIdx = currentIdx <= 0 ? visibleItems.length - 1 : currentIdx - 1;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = visibleItems.length - 1;
    visibleItems[nextIdx]?.focus();
  });

  document.getElementById('mobile-theme-btn')?.addEventListener('click', () => {
    cycleThemePreference();
    setMobileMenuOpen(false);
  });

  document.getElementById('mobile-glass-btn')?.addEventListener('click', () => {
    toggleGlassMode();
    setMobileMenuOpen(false);
  });

  document.getElementById('mobile-install-btn')?.addEventListener('click', () => {
    setMobileMenuOpen(false);
    void handleInstallAction();
  });

  document.getElementById('mobile-scanner-btn')?.addEventListener('click', () => {
    setMobileMenuOpen(false);
    if (currentRoute.view === 'scanner') {
      navigateTo({ view: 'converter' });
    } else {
      navigateTo({ view: 'scanner' });
    }
  });

  document.getElementById('mobile-guide-btn')?.addEventListener('click', () => {
    setMobileMenuOpen(false);
    if (currentRoute.view === 'guide') {
      navigateTo({ view: 'converter' });
    } else {
      navigateTo({ view: 'guide', tab: 'overview' });
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (e.button <= 0 && e.target instanceof Element) {
      const interactive = e.target.closest<HTMLElement>(HAPTIC_TAP_SELECTOR);
      if (interactive && !('disabled' in interactive && (interactive as HTMLButtonElement).disabled)) {
        triggerHaptic(10);
      }
    }

    if (!mobileMenuOpen || !mobilePopover || !mobileMenuBtn) return;
    const target = e.target as Node | null;
    if (target && !mobilePopover.contains(target) && !mobileMenuBtn.contains(target)) {
      setMobileMenuOpen(false);
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && mobileMenuOpen) {
      e.preventDefault();
      setMobileMenuOpen(false, { restoreFocus: true });
    }
  });
}

// ---- Runtime Boot ----

if (darkMediaQuery) {
  const handleSystemThemeChange = (): void => {
    if (themePreference === 'system') {
      applyAppearance();
    }
  };
  if (typeof darkMediaQuery.addEventListener === 'function') {
    darkMediaQuery.addEventListener('change', handleSystemThemeChange);
  } else if (typeof darkMediaQuery.addListener === 'function') {
    darkMediaQuery.addListener(handleSystemThemeChange);
  }
}

if (desktopMediaQuery) {
  const handleDesktopResize = (e: MediaQueryListEvent): void => {
    if (e.matches && mobileMenuOpen) {
      setMobileMenuOpen(false);
    }
  };
  if (typeof desktopMediaQuery.addEventListener === 'function') {
    desktopMediaQuery.addEventListener('change', handleDesktopResize);
  } else if (typeof desktopMediaQuery.addListener === 'function') {
    desktopMediaQuery.addListener(handleDesktopResize);
  }
}

applyAppearance();

workerPool.onTelemetry((next) => {
  telemetry = next;
  updateRuntimeChips();
  updateTelemetryBar();
});

window.addEventListener('hashchange', () => {
  applyRoute(parseHashRoute(window.location.hash));
});

window.addEventListener('popstate', () => {
  applyRoute(parseHashRoute(window.location.hash));
});

window.addEventListener('online', () => {
  isOnline = true;
  updateRuntimeChips();
});

window.addEventListener('offline', () => {
  isOnline = false;
  updateRuntimeChips();
});

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e as BeforeInstallPromptEvent;
  updateRuntimeChips();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  updateRuntimeChips();
});

registerSW({
  immediate: true,
  onOfflineReady() {
    offlineReady = true;
    updateRuntimeChips();
    showToast('Offline mode ready — PixelForge & codecs cached locally.');
  },
});

mountApp();

void outputStorage.init().then((usingOpfs) => {
  storageChecked = true;
  opfsReady = usingOpfs;
  updateRuntimeChips();
});
