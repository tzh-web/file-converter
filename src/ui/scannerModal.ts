import {
  DEFAULT_INSET_QUAD,
  FULL_FRAME_QUAD,
  applyScanFilter,
  cloneQuad,
  detectDocumentQuad,
  exportScannedCanvasToFile,
  isValidQuad,
  loadScannerSourceCanvas,
  rotateCanvas90,
  warpPerspective,
  type ScanFilterMode,
  type ScanQuad,
} from '../engine/documentScanner';
import type { ConversionWorkerPool } from '../engine/workerPool';
import type { ConversionOptions, FileItem } from '../types/converter';

export interface ScannerApplyResult {
  file: File;
  width: number;
  height: number;
  filter: ScanFilterMode;
}

export interface ScannerModalParams {
  item: FileItem;
  workerPool: ConversionWorkerPool;
  conversionOptions: ConversionOptions;
  onApply: (result: ScannerApplyResult) => void;
  onToast?: (msg: string) => void;
}

type ScannerViewMode = 'crop' | 'preview';

interface FilterPreset {
  id: ScanFilterMode;
  label: string;
  desc: string;
}

const FILTER_PRESETS: FilterPreset[] = [
  { id: 'original', label: 'Original', desc: 'Keep natural photo' },
  { id: 'magic-color', label: 'Magic Color', desc: 'Whiten paper, keep ink' },
  { id: 'grayscale', label: 'Grayscale', desc: 'Crisp monochrome scan' },
  { id: 'bw', label: 'B&W Scan', desc: 'Adaptive high-contrast PNG' },
];

const CORNER_LABELS = ['Top-left corner', 'Top-right corner', 'Bottom-right corner', 'Bottom-left corner'];
const PREVIEW_MAX_EDGE = 1000;
const EXPORT_MAX_EDGE = 3200;

let activeCloseScanner: (() => void) | null = null;

function releaseCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function estimateOutputDims(
  sourceCanvas: HTMLCanvasElement,
  quad: ScanQuad,
  maxEdge: number,
): { width: number; height: number } {
  const maxX = Math.max(0, sourceCanvas.width - 1);
  const maxY = Math.max(0, sourceCanvas.height - 1);
  const pts = quad.map((q) => ({ x: q.x * maxX, y: q.y * maxY }));
  const topLen = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
  const botLen = Math.hypot(pts[2].x - pts[3].x, pts[2].y - pts[3].y);
  const leftLen = Math.hypot(pts[3].x - pts[0].x, pts[3].y - pts[0].y);
  const rightLen = Math.hypot(pts[2].x - pts[1].x, pts[2].y - pts[1].y);

  const rawW = Math.max(16, Math.max(topLen, botLen));
  const rawH = Math.max(16, Math.max(leftLen, rightLen));
  const scale = maxEdge > 0 && Math.max(rawW, rawH) > maxEdge ? maxEdge / Math.max(rawW, rawH) : 1;
  return {
    width: Math.max(16, Math.round(rawW * scale)),
    height: Math.max(16, Math.round(rawH * scale)),
  };
}

function filterLabel(mode: ScanFilterMode): string {
  return FILTER_PRESETS.find((p) => p.id === mode)?.label ?? mode;
}

/**
 * Opens PixelForge's 100% browser-local Document Scanner modal for cropping/deskewing
 * and enhancing a queue item before exporting or compiling into PDF/Book Studio.
 */
export function openScannerModal(params: ScannerModalParams): void {
  if (activeCloseScanner) {
    activeCloseScanner();
    activeCloseScanner = null;
  }

  let closed = false;
  let applying = false;
  let sourceCanvas: HTMLCanvasElement | null = null;
  let cachedWarpCanvas: HTMLCanvasElement | null = null;
  let cachedWarpRevision = -1;
  let quadRevision = 0;

  let mode: ScannerViewMode = 'crop';
  let quad: ScanQuad = cloneQuad(DEFAULT_INSET_QUAD);
  let filter: ScanFilterMode = 'magic-color';
  let contrast = 0;
  let brightness = 0;
  let previewRafId: number | null = null;

  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  // ---- Root Modal Shell ----
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop scanner-modal-backdrop';
  backdrop.id = 'scanner-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'scanner-modal-title');

  const card = document.createElement('div');
  card.className = 'modal-card scanner-modal-card';

  // ---- Header ----
  const head = document.createElement('div');
  head.className = 'modal-head scanner-modal-head';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'scanner-modal-title-wrap';

  const iconBox = document.createElement('div');
  iconBox.className = 'scanner-modal-icon';
  iconBox.setAttribute('aria-hidden', 'true');
  iconBox.innerHTML = `
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 7V5a2 2 0 0 1 2-2h2" />
      <path d="M17 3h2a2 2 0 0 1 2 2v2" />
      <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
      <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
      <line x1="7" y1="12" x2="17" y2="12" />
    </svg>
  `;

  const titleText = document.createElement('div');
  titleText.className = 'scanner-modal-title-text';

  const titleEl = document.createElement('h2');
  titleEl.className = 'modal-title';
  titleEl.id = 'scanner-modal-title';
  titleEl.textContent = 'Document Scanner';

  const subtitleEl = document.createElement('p');
  subtitleEl.className = 'scanner-modal-subtitle mono';
  subtitleEl.textContent = params.item.name;
  subtitleEl.title = params.item.name;

  titleText.append(titleEl, subtitleEl);
  titleWrap.append(iconBox, titleText);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'scanner-close-btn';
  closeBtn.className = 'btn btn-ghost btn-sm';
  closeBtn.setAttribute('aria-label', 'Close document scanner');
  closeBtn.textContent = 'Close (Esc)';

  head.append(titleWrap, closeBtn);

  // ---- Body Grid ----
  const body = document.createElement('div');
  body.className = 'scanner-studio-body';

  // ---- Left Controls Pane ----
  const controlsPane = document.createElement('div');
  controlsPane.className = 'scanner-controls-pane';

  // Mode Tabs
  const modeTabs = document.createElement('div');
  modeTabs.className = 'scanner-mode-tabs';
  modeTabs.setAttribute('role', 'tablist');
  modeTabs.setAttribute('aria-label', 'Scanner step');

  const cropTabBtn = document.createElement('button');
  cropTabBtn.type = 'button';
  cropTabBtn.id = 'scanner-tab-crop';
  cropTabBtn.className = 'scanner-mode-tab active';
  cropTabBtn.setAttribute('role', 'tab');
  cropTabBtn.setAttribute('aria-selected', 'true');
  cropTabBtn.textContent = '1. Crop & Deskew';

  const previewTabBtn = document.createElement('button');
  previewTabBtn.type = 'button';
  previewTabBtn.id = 'scanner-tab-preview';
  previewTabBtn.className = 'scanner-mode-tab';
  previewTabBtn.setAttribute('role', 'tab');
  previewTabBtn.setAttribute('aria-selected', 'false');
  previewTabBtn.textContent = '2. Enhance Preview';

  modeTabs.append(cropTabBtn, previewTabBtn);

  // Scrollable control groups
  const controlsScroll = document.createElement('div');
  controlsScroll.className = 'scanner-controls-scroll';

  // Corner Quick Actions
  const cornerSection = document.createElement('section');
  cornerSection.className = 'scanner-control-section';
  const cornerHeading = document.createElement('h3');
  cornerHeading.className = 'scanner-section-label';
  cornerHeading.textContent = 'Corners & Orientation';

  const cornerBtnRow = document.createElement('div');
  cornerBtnRow.className = 'scanner-quick-actions';

  const autoDetectBtn = document.createElement('button');
  autoDetectBtn.type = 'button';
  autoDetectBtn.id = 'scanner-auto-detect-btn';
  autoDetectBtn.className = 'btn btn-ghost btn-sm';
  autoDetectBtn.textContent = 'Auto-Detect';

  const fullFrameBtn = document.createElement('button');
  fullFrameBtn.type = 'button';
  fullFrameBtn.id = 'scanner-full-frame-btn';
  fullFrameBtn.className = 'btn btn-ghost btn-sm';
  fullFrameBtn.textContent = 'Full Frame';

  const rotateBtn = document.createElement('button');
  rotateBtn.type = 'button';
  rotateBtn.id = 'scanner-rotate-btn';
  rotateBtn.className = 'btn btn-ghost btn-sm';
  rotateBtn.textContent = 'Rotate 90°';

  cornerBtnRow.append(autoDetectBtn, fullFrameBtn, rotateBtn);
  cornerSection.append(cornerHeading, cornerBtnRow);

  // Filter Presets
  const filterSection = document.createElement('section');
  filterSection.className = 'scanner-control-section';
  const filterHeading = document.createElement('h3');
  filterHeading.className = 'scanner-section-label';
  filterHeading.textContent = 'Enhancement Filter';

  const filterGrid = document.createElement('div');
  filterGrid.className = 'scanner-filter-group';
  filterGrid.setAttribute('role', 'radiogroup');
  filterGrid.setAttribute('aria-label', 'Document enhancement filter');

  const filterButtons = new Map<ScanFilterMode, HTMLButtonElement>();
  for (const preset of FILTER_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = `scanner-filter-${preset.id}`;
    btn.className = `scanner-filter-pill${preset.id === filter ? ' active' : ''}`;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(preset.id === filter));

    const labelSpan = document.createElement('span');
    labelSpan.className = 'scanner-filter-title';
    labelSpan.textContent = preset.label;

    const descSpan = document.createElement('span');
    descSpan.className = 'scanner-filter-desc';
    descSpan.textContent = preset.desc;

    btn.append(labelSpan, descSpan);
    filterButtons.set(preset.id, btn);
    filterGrid.appendChild(btn);
  }
  filterSection.append(filterHeading, filterGrid);

  // Tone Sliders
  const toneSection = document.createElement('section');
  toneSection.className = 'scanner-control-section';

  const toneHeaderRow = document.createElement('div');
  toneHeaderRow.className = 'scanner-section-head-row';
  const toneHeading = document.createElement('h3');
  toneHeading.className = 'scanner-section-label';
  toneHeading.textContent = 'Tone Adjustments';

  const resetToneBtn = document.createElement('button');
  resetToneBtn.type = 'button';
  resetToneBtn.id = 'scanner-reset-tone-btn';
  resetToneBtn.className = 'btn btn-ghost btn-xs';
  resetToneBtn.textContent = 'Reset';
  toneHeaderRow.append(toneHeading, resetToneBtn);

  const contrastRow = document.createElement('label');
  contrastRow.className = 'scanner-slider-row';
  const contrastMeta = document.createElement('div');
  contrastMeta.className = 'scanner-slider-meta';
  const contrastTitle = document.createElement('span');
  contrastTitle.textContent = 'Contrast';
  const contrastVal = document.createElement('span');
  contrastVal.className = 'mono';
  contrastVal.textContent = '0';
  contrastMeta.append(contrastTitle, contrastVal);
  const contrastInput = document.createElement('input');
  contrastInput.type = 'range';
  contrastInput.id = 'scanner-contrast-slider';
  contrastInput.min = '-50';
  contrastInput.max = '50';
  contrastInput.step = '1';
  contrastInput.value = '0';
  contrastRow.append(contrastMeta, contrastInput);

  const brightnessRow = document.createElement('label');
  brightnessRow.className = 'scanner-slider-row';
  const brightnessMeta = document.createElement('div');
  brightnessMeta.className = 'scanner-slider-meta';
  const brightnessTitle = document.createElement('span');
  brightnessTitle.textContent = 'Brightness';
  const brightnessVal = document.createElement('span');
  brightnessVal.className = 'mono';
  brightnessVal.textContent = '0';
  brightnessMeta.append(brightnessTitle, brightnessVal);
  const brightnessInput = document.createElement('input');
  brightnessInput.type = 'range';
  brightnessInput.id = 'scanner-brightness-slider';
  brightnessInput.min = '-50';
  brightnessInput.max = '50';
  brightnessInput.step = '1';
  brightnessInput.value = '0';
  brightnessRow.append(brightnessMeta, brightnessInput);

  toneSection.append(toneHeaderRow, contrastRow, brightnessRow);
  controlsScroll.append(cornerSection, filterSection, toneSection);
  controlsPane.append(modeTabs, controlsScroll);

  // ---- Right Stage Pane ----
  const stagePane = document.createElement('div');
  stagePane.className = 'scanner-stage';

  // Loading / Error state overlay
  const statusOverlay = document.createElement('div');
  statusOverlay.className = 'scanner-status-overlay';
  const statusText = document.createElement('p');
  statusText.className = 'scanner-status-text';
  statusText.textContent = 'Loading image for scanner…';
  statusOverlay.appendChild(statusText);

  // Crop View
  const cropStage = document.createElement('div');
  cropStage.className = 'scanner-crop-stage';
  cropStage.hidden = true;

  const canvasWrap = document.createElement('div');
  canvasWrap.className = 'scanner-canvas-wrap';

  const cropCanvas = document.createElement('canvas');
  cropCanvas.className = 'scanner-canvas scanner-source-canvas';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const overlaySvg = document.createElementNS(SVG_NS, 'svg');
  overlaySvg.setAttribute('class', 'scanner-overlay');
  overlaySvg.setAttribute('viewBox', '0 0 1000 1000');
  overlaySvg.setAttribute('preserveAspectRatio', 'none');
  overlaySvg.setAttribute('aria-hidden', 'true');

  const outsideMaskPath = document.createElementNS(SVG_NS, 'path');
  outsideMaskPath.setAttribute('class', 'scanner-overlay-dim');
  outsideMaskPath.setAttribute('fill-rule', 'evenodd');

  const gridLines: SVGLineElement[] = [];
  for (let i = 0; i < 4; i++) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('class', 'scanner-overlay-grid');
    gridLines.push(line);
  }

  const quadBorder = document.createElementNS(SVG_NS, 'polygon');
  quadBorder.setAttribute('class', 'scanner-overlay-border');

  overlaySvg.append(outsideMaskPath, ...gridLines, quadBorder);

  const handles: HTMLButtonElement[] = [];
  for (let i = 0; i < 4; i++) {
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'scanner-handle';
    handle.dataset.corner = String(i);
    handle.setAttribute('aria-label', CORNER_LABELS[i]);
    const dot = document.createElement('span');
    dot.className = 'scanner-handle-dot';
    dot.setAttribute('aria-hidden', 'true');
    handle.appendChild(dot);
    handles.push(handle);
  }

  canvasWrap.append(cropCanvas, overlaySvg, ...handles);
  cropStage.appendChild(canvasWrap);

  // Preview View
  const previewStage = document.createElement('div');
  previewStage.className = 'scanner-preview-stage';
  previewStage.hidden = true;

  const previewCanvas = document.createElement('canvas');
  previewCanvas.className = 'scanner-canvas scanner-preview-canvas';

  const previewBadge = document.createElement('div');
  previewBadge.className = 'scanner-preview-badge mono';
  previewBadge.textContent = '';

  previewStage.append(previewCanvas, previewBadge);

  stagePane.append(statusOverlay, cropStage, previewStage);
  body.append(controlsPane, stagePane);

  // ---- Footer ----
  const foot = document.createElement('div');
  foot.className = 'scanner-modal-foot';

  const footHint = document.createElement('span');
  footHint.className = 'scanner-foot-hint';
  footHint.textContent = 'Drag corners to deskew · Arrow keys nudge focused corner';

  const footActions = document.createElement('div');
  footActions.className = 'scanner-foot-actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.id = 'scanner-cancel-btn';
  cancelBtn.className = 'btn btn-ghost btn-sm';
  cancelBtn.textContent = 'Cancel';

  const applyBtn = document.createElement('button');
  applyBtn.type = 'button';
  applyBtn.id = 'scanner-apply-btn';
  applyBtn.className = 'btn btn-mint btn-sm';
  applyBtn.textContent = 'Apply Scan';
  applyBtn.disabled = true;

  footActions.append(cancelBtn, applyBtn);
  foot.append(footHint, footActions);

  card.append(head, body, foot);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  // ---- Rendering & Sync Helpers ----

  const formatSigned = (val: number): string => (val > 0 ? `+${val}` : String(val));

  const setInteractiveDisabled = (disabled: boolean): void => {
    autoDetectBtn.disabled = disabled || !sourceCanvas;
    fullFrameBtn.disabled = disabled || !sourceCanvas;
    rotateBtn.disabled = disabled || !sourceCanvas;
    cropTabBtn.disabled = disabled;
    previewTabBtn.disabled = disabled;
    resetToneBtn.disabled = disabled;
    contrastInput.disabled = disabled;
    brightnessInput.disabled = disabled;
    applyBtn.disabled = disabled || !sourceCanvas;
    cancelBtn.disabled = disabled;
    closeBtn.disabled = disabled;
    filterButtons.forEach((btn) => {
      btn.disabled = disabled;
    });
    handles.forEach((h) => {
      h.disabled = disabled;
    });
  };

  const fitCropFrame = (): void => {
    if (!sourceCanvas || cropStage.hidden) return;
    const stageRect = cropStage.getBoundingClientRect();
    const padX = 36;
    const padY = 36;
    const availW = Math.max(80, stageRect.width - padX);
    const availH = Math.max(80, stageRect.height - padY);

    const imgW = sourceCanvas.width;
    const imgH = sourceCanvas.height;
    const scale = Math.min(availW / imgW, availH / imgH);
    const drawW = Math.max(40, Math.floor(imgW * scale));
    const drawH = Math.max(40, Math.floor(imgH * scale));

    canvasWrap.style.width = `${drawW}px`;
    canvasWrap.style.height = `${drawH}px`;
  };

  const drawSourceToCropCanvas = (): void => {
    if (!sourceCanvas) return;
    cropCanvas.width = sourceCanvas.width;
    cropCanvas.height = sourceCanvas.height;
    const ctx = cropCanvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(sourceCanvas, 0, 0);
  };

  const renderQuadOverlay = (): void => {
    const pts = quad.map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`);
    quadBorder.setAttribute('points', pts.join(' '));

    const outer = 'M0,0 H1000 V1000 H0 Z';
    const inner = `M${(quad[0].x * 1000).toFixed(1)},${(quad[0].y * 1000).toFixed(1)} L${(quad[1].x * 1000).toFixed(1)},${(quad[1].y * 1000).toFixed(1)} L${(quad[2].x * 1000).toFixed(1)},${(quad[2].y * 1000).toFixed(1)} L${(quad[3].x * 1000).toFixed(1)},${(quad[3].y * 1000).toFixed(1)} Z`;
    outsideMaskPath.setAttribute('d', `${outer} ${inner}`);

    const lerp = (
      a: { x: number; y: number },
      b: { x: number; y: number },
      t: number,
    ): { x: number; y: number } => ({
      x: (a.x + (b.x - a.x) * t) * 1000,
      y: (a.y + (b.y - a.y) * t) * 1000,
    });

    const thirds = [1 / 3, 2 / 3];
    thirds.forEach((t, idx) => {
      const top = lerp(quad[0], quad[1], t);
      const bot = lerp(quad[3], quad[2], t);
      gridLines[idx].setAttribute('x1', top.x.toFixed(1));
      gridLines[idx].setAttribute('y1', top.y.toFixed(1));
      gridLines[idx].setAttribute('x2', bot.x.toFixed(1));
      gridLines[idx].setAttribute('y2', bot.y.toFixed(1));

      const left = lerp(quad[0], quad[3], t);
      const right = lerp(quad[1], quad[2], t);
      gridLines[idx + 2].setAttribute('x1', left.x.toFixed(1));
      gridLines[idx + 2].setAttribute('y1', left.y.toFixed(1));
      gridLines[idx + 2].setAttribute('x2', right.x.toFixed(1));
      gridLines[idx + 2].setAttribute('y2', right.y.toFixed(1));
    });

    for (let i = 0; i < 4; i++) {
      handles[i].style.left = `${(quad[i].x * 100).toFixed(3)}%`;
      handles[i].style.top = `${(quad[i].y * 100).toFixed(3)}%`;
    }
  };

  const renderPreview = (): void => {
    if (!sourceCanvas || closed) return;

    if (!cachedWarpCanvas || cachedWarpRevision !== quadRevision) {
      releaseCanvas(cachedWarpCanvas);
      cachedWarpCanvas = warpPerspective(sourceCanvas, quad, PREVIEW_MAX_EDGE);
      cachedWarpRevision = quadRevision;
    }

    previewCanvas.width = cachedWarpCanvas.width;
    previewCanvas.height = cachedWarpCanvas.height;
    const pctx = previewCanvas.getContext('2d', { willReadFrequently: true });
    if (!pctx) return;

    pctx.drawImage(cachedWarpCanvas, 0, 0);
    applyScanFilter(previewCanvas, { filter, contrast, brightness });

    const est = estimateOutputDims(sourceCanvas, quad, EXPORT_MAX_EDGE);
    previewBadge.textContent = `${est.width} × ${est.height} px · ${filterLabel(filter)}`;
  };

  const schedulePreviewRender = (): void => {
    if (previewRafId !== null) return;
    previewRafId = window.requestAnimationFrame(() => {
      previewRafId = null;
      if (!closed && mode === 'preview') {
        renderPreview();
      }
    });
  };

  const setMode = (nextMode: ScannerViewMode): void => {
    mode = nextMode;
    const isCrop = mode === 'crop';
    cropTabBtn.classList.toggle('active', isCrop);
    cropTabBtn.setAttribute('aria-selected', String(isCrop));
    previewTabBtn.classList.toggle('active', !isCrop);
    previewTabBtn.setAttribute('aria-selected', String(!isCrop));

    if (!sourceCanvas) return;
    cropStage.hidden = !isCrop;
    previewStage.hidden = isCrop;

    if (isCrop) {
      window.requestAnimationFrame(() => {
        if (!closed) {
          fitCropFrame();
          renderQuadOverlay();
        }
      });
    } else {
      renderPreview();
    }
  };

  const updateFilterButtons = (): void => {
    filterButtons.forEach((btn, id) => {
      const active = id === filter;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    });
  };

  const invalidateQuad = (): void => {
    quadRevision++;
    renderQuadOverlay();
    if (mode === 'preview') {
      schedulePreviewRender();
    }
  };

  // ---- Pointer Dragging & Keyboard Nudge ----
  let activePointerId: number | null = null;
  let activeCornerIdx = -1;

  const updateCornerFromPointer = (clientX: number, clientY: number): void => {
    if (activeCornerIdx < 0) return;
    const rect = canvasWrap.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    const candidate = cloneQuad(quad);
    candidate[activeCornerIdx] = { x: nx, y: ny };

    if (isValidQuad(candidate)) {
      quad = candidate;
      invalidateQuad();
    }
  };

  const handlePointerDown = (e: PointerEvent): void => {
    const handle = e.currentTarget as HTMLButtonElement | null;
    if (!handle || applying || !sourceCanvas) return;
    const idx = Number(handle.dataset.corner);
    if (Number.isNaN(idx) || idx < 0 || idx > 3) return;

    e.preventDefault();
    e.stopPropagation();
    activePointerId = e.pointerId;
    activeCornerIdx = idx;
    handle.classList.add('is-dragging');
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      // Ignore environments without pointer capture support
    }
    updateCornerFromPointer(e.clientX, e.clientY);
  };

  const handlePointerMove = (e: PointerEvent): void => {
    if (activePointerId !== e.pointerId || activeCornerIdx < 0) return;
    e.preventDefault();
    updateCornerFromPointer(e.clientX, e.clientY);
  };

  const handlePointerUp = (e: PointerEvent): void => {
    if (activePointerId !== e.pointerId) return;
    const handle = handles[activeCornerIdx];
    handle?.classList.remove('is-dragging');
    if (handle) {
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if already released
      }
    }
    activePointerId = null;
    activeCornerIdx = -1;
  };

  const handleCornerKeyDown = (e: KeyboardEvent): void => {
    const handle = e.currentTarget as HTMLButtonElement | null;
    if (!handle || applying || !sourceCanvas) return;
    const idx = Number(handle.dataset.corner);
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
    const candidate = cloneQuad(quad);
    candidate[idx] = {
      x: Math.max(0, Math.min(1, candidate[idx].x + dx)),
      y: Math.max(0, Math.min(1, candidate[idx].y + dy)),
    };
    if (isValidQuad(candidate)) {
      quad = candidate;
      invalidateQuad();
    }
  };

  handles.forEach((handle) => {
    handle.addEventListener('pointerdown', handlePointerDown);
    handle.addEventListener('pointermove', handlePointerMove);
    handle.addEventListener('pointerup', handlePointerUp);
    handle.addEventListener('pointercancel', handlePointerUp);
    handle.addEventListener('keydown', handleCornerKeyDown);
  });

  // ---- Control Handlers ----
  const onCropTabClick = (): void => setMode('crop');
  const onPreviewTabClick = (): void => setMode('preview');

  const onAutoDetectClick = (): void => {
    if (!sourceCanvas || applying) return;
    quad = detectDocumentQuad(sourceCanvas);
    invalidateQuad();
    if (mode !== 'crop') {
      setMode('crop');
    }
  };

  const onFullFrameClick = (): void => {
    if (!sourceCanvas || applying) return;
    quad = cloneQuad(FULL_FRAME_QUAD);
    invalidateQuad();
    if (mode !== 'crop') {
      setMode('crop');
    }
  };

  const onRotateClick = (): void => {
    if (!sourceCanvas || applying) return;
    const rotated = rotateCanvas90(sourceCanvas);
    releaseCanvas(sourceCanvas);
    sourceCanvas = rotated;
    releaseCanvas(cachedWarpCanvas);
    cachedWarpCanvas = null;
    cachedWarpRevision = -1;

    drawSourceToCropCanvas();
    quad = detectDocumentQuad(sourceCanvas);
    quadRevision++;
    if (mode === 'crop') {
      fitCropFrame();
      renderQuadOverlay();
    } else {
      renderPreview();
    }
  };

  filterButtons.forEach((btn, id) => {
    btn.addEventListener('click', () => {
      if (applying) return;
      filter = id;
      updateFilterButtons();
      if (mode !== 'preview') {
        setMode('preview');
      } else {
        schedulePreviewRender();
      }
    });
  });

  const onContrastInput = (): void => {
    contrast = Number(contrastInput.value) || 0;
    contrastVal.textContent = formatSigned(contrast);
    if (mode !== 'preview') {
      setMode('preview');
    } else {
      schedulePreviewRender();
    }
  };

  const onBrightnessInput = (): void => {
    brightness = Number(brightnessInput.value) || 0;
    brightnessVal.textContent = formatSigned(brightness);
    if (mode !== 'preview') {
      setMode('preview');
    } else {
      schedulePreviewRender();
    }
  };

  const onResetToneClick = (): void => {
    contrast = 0;
    brightness = 0;
    contrastInput.value = '0';
    brightnessInput.value = '0';
    contrastVal.textContent = '0';
    brightnessVal.textContent = '0';
    if (mode === 'preview') {
      schedulePreviewRender();
    }
  };

  const onApplyClick = async (): Promise<void> => {
    if (!sourceCanvas || applying || closed) return;
    applying = true;
    applyBtn.textContent = 'Applying scan…';
    setInteractiveDisabled(true);

    // Yield one frame so the button label paints before warping full resolution
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));

    let exportCanvas: HTMLCanvasElement | null = null;
    try {
      exportCanvas = warpPerspective(sourceCanvas, quad, EXPORT_MAX_EDGE);
      applyScanFilter(exportCanvas, { filter, contrast, brightness });
      const file = await exportScannedCanvasToFile(exportCanvas, params.item.name, filter);
      if (closed) return;

      const result: ScannerApplyResult = {
        file,
        width: exportCanvas.width,
        height: exportCanvas.height,
        filter,
      };
      releaseCanvas(exportCanvas);
      exportCanvas = null;
      closeModal();
      params.onApply(result);
    } catch (err) {
      if (closed) return;
      const msg = err instanceof Error ? err.message : 'Failed to apply document scan.';
      params.onToast?.(msg);
      applying = false;
      applyBtn.textContent = 'Apply Scan';
      setInteractiveDisabled(false);
    } finally {
      releaseCanvas(exportCanvas);
    }
  };

  // ---- Cleanup & Close ----
  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (!closed && mode === 'crop' && sourceCanvas) {
            fitCropFrame();
          }
        })
      : null;

  const onWindowResize = (): void => {
    if (!closed && mode === 'crop' && sourceCanvas) {
      fitCropFrame();
    }
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && !applying) {
      e.preventDefault();
      closeModal();
    }
  };

  const onBackdropClick = (e: MouseEvent): void => {
    if (e.target === backdrop && !applying) {
      closeModal();
    }
  };

  const closeModal = (): void => {
    if (closed) return;
    closed = true;

    if (previewRafId !== null) {
      window.cancelAnimationFrame(previewRafId);
      previewRafId = null;
    }

    resizeObserver?.disconnect();
    window.removeEventListener('resize', onWindowResize);
    window.removeEventListener('keydown', onKeyDown);
    backdrop.removeEventListener('click', onBackdropClick);
    closeBtn.removeEventListener('click', closeModal);
    cancelBtn.removeEventListener('click', closeModal);
    cropTabBtn.removeEventListener('click', onCropTabClick);
    previewTabBtn.removeEventListener('click', onPreviewTabClick);
    autoDetectBtn.removeEventListener('click', onAutoDetectClick);
    fullFrameBtn.removeEventListener('click', onFullFrameClick);
    rotateBtn.removeEventListener('click', onRotateClick);
    contrastInput.removeEventListener('input', onContrastInput);
    brightnessInput.removeEventListener('input', onBrightnessInput);
    resetToneBtn.removeEventListener('click', onResetToneClick);
    applyBtn.removeEventListener('click', onApplyClick);

    handles.forEach((handle) => {
      handle.removeEventListener('pointerdown', handlePointerDown);
      handle.removeEventListener('pointermove', handlePointerMove);
      handle.removeEventListener('pointerup', handlePointerUp);
      handle.removeEventListener('pointercancel', handlePointerUp);
      handle.removeEventListener('keydown', handleCornerKeyDown);
    });

    releaseCanvas(sourceCanvas);
    sourceCanvas = null;
    releaseCanvas(cachedWarpCanvas);
    cachedWarpCanvas = null;
    releaseCanvas(cropCanvas);
    releaseCanvas(previewCanvas);

    backdrop.remove();
    document.body.style.overflow = prevOverflow;
    if (activeCloseScanner === closeModal) {
      activeCloseScanner = null;
    }
  };

  activeCloseScanner = closeModal;

  cropTabBtn.addEventListener('click', onCropTabClick);
  previewTabBtn.addEventListener('click', onPreviewTabClick);
  autoDetectBtn.addEventListener('click', onAutoDetectClick);
  fullFrameBtn.addEventListener('click', onFullFrameClick);
  rotateBtn.addEventListener('click', onRotateClick);
  contrastInput.addEventListener('input', onContrastInput);
  brightnessInput.addEventListener('input', onBrightnessInput);
  resetToneBtn.addEventListener('click', onResetToneClick);
  applyBtn.addEventListener('click', onApplyClick);
  closeBtn.addEventListener('click', closeModal);
  cancelBtn.addEventListener('click', closeModal);
  backdrop.addEventListener('click', onBackdropClick);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onWindowResize);
  resizeObserver?.observe(cropStage);

  setInteractiveDisabled(true);

  // ---- Async Source Decode ----
  void (async () => {
    try {
      const loaded = await loadScannerSourceCanvas(
        params.item,
        params.workerPool,
        params.conversionOptions,
        EXPORT_MAX_EDGE,
      );
      if (closed) {
        releaseCanvas(loaded);
        return;
      }

      sourceCanvas = loaded;
      drawSourceToCropCanvas();
      quad = detectDocumentQuad(sourceCanvas);
      quadRevision++;

      statusOverlay.hidden = true;
      setInteractiveDisabled(false);
      setMode(mode);
      if (!cropStage.hidden) {
        fitCropFrame();
        renderQuadOverlay();
      }
    } catch (err) {
      if (closed) return;
      const msg = err instanceof Error ? err.message : 'Unable to decode image for scanning.';
      statusText.textContent = msg;
      statusOverlay.classList.add('is-error');
      closeBtn.disabled = false;
      cancelBtn.disabled = false;
      params.onToast?.(msg);
    }
  })();
}
