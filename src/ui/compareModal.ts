import { formatBytes } from '../engine/formatDetect';
import type { FileItem, InputFormat } from '../types/converter';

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

const NON_PREVIEWABLE_OUTPUT_MIMES = new Set<string>(['image/tiff']);

let activeCloseModal: (() => void) | null = null;

function formatLabel(fmt: string): string {
  return fmt === 'jpeg' ? 'JPG' : fmt.toUpperCase();
}

function outputFormatFromItem(item: FileItem, blob: Blob): string {
  const ext = item.outputName?.split('.').pop();
  if (ext) return ext.toUpperCase();
  const mimeSub = blob.type.split('/')[1];
  return mimeSub ? mimeSub.replace('+xml', '').toUpperCase() : 'OUT';
}

function computeDeltaText(origBytes: number, outBytes: number): {
  label: string;
  isSavings: boolean;
} {
  if (origBytes <= 0) {
    return { label: '0%', isSavings: false };
  }
  const pct = ((origBytes - outBytes) / origBytes) * 100;
  if (pct >= 0.05) {
    return { label: `-${pct.toFixed(1)}% saved`, isSavings: true };
  }
  if (pct <= -0.05) {
    return { label: `+${Math.abs(pct).toFixed(1)}%`, isSavings: false };
  }
  return { label: '0% change', isSavings: false };
}

function triggerBlobDownload(url: string, fileName: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * Opens an interactive split-compare lightbox comparing the original file and converted output.
 * Automatically manages pointer dragging, keyboard scrubbing, non-previewable format fallbacks,
 * and ObjectURL revocation on close.
 */
export function openCompareModal(item: FileItem, outputBlob: Blob): void {
  if (activeCloseModal) {
    activeCloseModal();
    activeCloseModal = null;
  }

  const outputUrl = URL.createObjectURL(outputBlob);
  const canTryOriginal = BROWSER_PREVIEWABLE_INPUTS.has(item.detectedFormat);
  const originalUrl = canTryOriginal ? URL.createObjectURL(item.file) : null;
  const canTryOutput = !NON_PREVIEWABLE_OUTPUT_MIMES.has(
    (item.outputMime || outputBlob.type || '').toLowerCase(),
  );

  const origFmt = formatLabel(item.detectedFormat);
  const outFmt = outputFormatFromItem(item, outputBlob);
  const delta = computeDeltaText(item.size, outputBlob.size);

  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.id = 'compare-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'compare-modal-title');

  const card = document.createElement('div');
  card.className = 'modal-card';

  // ---- Header ----
  const head = document.createElement('div');
  head.className = 'modal-head';

  const titleWrap = document.createElement('div');
  titleWrap.style.display = 'flex';
  titleWrap.style.alignItems = 'center';
  titleWrap.style.gap = '10px';
  titleWrap.style.minWidth = '0';

  const titleEl = document.createElement('h2');
  titleEl.className = 'modal-title';
  titleEl.id = 'compare-modal-title';
  titleEl.textContent = item.outputName ? `${item.name} → ${item.outputName}` : item.name;
  titleEl.style.overflow = 'hidden';
  titleEl.style.textOverflow = 'ellipsis';
  titleEl.style.whiteSpace = 'nowrap';

  titleWrap.appendChild(titleEl);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'compare-close-btn';
  closeBtn.className = 'btn btn-ghost btn-sm';
  closeBtn.setAttribute('aria-label', 'Close comparison modal');
  closeBtn.textContent = 'Close (Esc)';

  head.append(titleWrap, closeBtn);

  // ---- Stage ----
  const stage = document.createElement('div');
  stage.className = 'compare-stage';

  let splitPercent = 50;
  let splitEnabled = false;
  let isDragging = false;

  let frameEl: HTMLDivElement | null = null;
  let overlayEl: HTMLDivElement | null = null;
  let dividerEl: HTMLDivElement | null = null;

  const setSplit = (nextPct: number): void => {
    splitPercent = Math.max(0, Math.min(100, nextPct));
    if (overlayEl) {
      overlayEl.style.clipPath = `inset(0 ${100 - splitPercent}% 0 0)`;
    }
    if (dividerEl) {
      dividerEl.style.left = `${splitPercent}%`;
      dividerEl.setAttribute('aria-valuenow', String(Math.round(splitPercent)));
    }
  };

  const renderNonPreviewableOutput = (): void => {
    splitEnabled = false;
    stage.replaceChildren();

    const notice = document.createElement('div');
    notice.style.maxWidth = '440px';
    notice.style.margin = '24px';
    notice.style.padding = '20px 22px';
    notice.style.borderRadius = '12px';
    notice.style.background = 'var(--bg-surface)';
    notice.style.border = '1px solid var(--border-subtle)';
    notice.style.textAlign = 'center';
    notice.style.boxShadow = 'var(--shadow-md)';

    const h = document.createElement('p');
    h.style.margin = '0 0 6px';
    h.style.fontWeight = '600';
    h.style.color = 'var(--text-primary)';
    h.textContent = `${outFmt} preview unavailable in browser`;

    const p = document.createElement('p');
    p.style.margin = '0';
    p.style.fontSize = '12.5px';
    p.style.color = 'var(--text-secondary)';
    p.textContent = `Your browser does not natively render ${outFmt} inside <img> elements. The converted file (${formatBytes(outputBlob.size)}) is complete and ready to download below.`;

    notice.append(h, p);
    stage.appendChild(notice);
  };

  const renderSingleConvertedView = (reason: string): void => {
    splitEnabled = false;
    overlayEl = null;
    dividerEl = null;
    stage.replaceChildren();

    if (!canTryOutput) {
      renderNonPreviewableOutput();
      return;
    }

    const frame = document.createElement('div');
    frame.className = 'compare-frame';
    frameEl = frame;

    const outImg = document.createElement('img');
    outImg.className = 'compare-img';
    outImg.src = outputUrl;
    outImg.alt = `Converted ${outFmt} preview`;
    outImg.onerror = () => renderNonPreviewableOutput();

    frame.appendChild(outImg);

    const leftPill = document.createElement('div');
    leftPill.className = 'compare-pill left';
    leftPill.textContent = reason;

    const rightPill = document.createElement('div');
    rightPill.className = 'compare-pill right mono';
    rightPill.textContent = `Converted · ${outFmt} · ${formatBytes(outputBlob.size)}`;

    stage.append(frame, leftPill, rightPill);
  };

  const renderSplitView = (): void => {
    if (!canTryOutput) {
      renderNonPreviewableOutput();
      return;
    }
    if (!originalUrl) {
      renderSingleConvertedView(
        `${origFmt} original not directly browser-previewable — showing converted output`,
      );
      return;
    }

    splitEnabled = true;
    stage.replaceChildren();

    const frame = document.createElement('div');
    frame.className = 'compare-frame';
    frameEl = frame;

    const baseImg = document.createElement('img');
    baseImg.className = 'compare-img';
    baseImg.src = outputUrl;
    baseImg.alt = `Converted ${outFmt} preview`;
    baseImg.draggable = false;
    baseImg.onerror = () => renderNonPreviewableOutput();

    const overlay = document.createElement('div');
    overlay.className = 'compare-overlay';
    overlay.style.clipPath = `inset(0 ${100 - splitPercent}% 0 0)`;
    overlayEl = overlay;

    const origImg = document.createElement('img');
    origImg.src = originalUrl;
    origImg.alt = `Original ${origFmt} preview`;
    origImg.draggable = false;
    origImg.onerror = () => {
      renderSingleConvertedView(
        `${origFmt} original could not be rendered natively — showing converted output`,
      );
    };
    overlay.appendChild(origImg);

    const divider = document.createElement('div');
    divider.className = 'compare-divider';
    divider.id = 'compare-split-divider';
    divider.style.left = `${splitPercent}%`;
    divider.setAttribute('role', 'slider');
    divider.setAttribute('tabindex', '0');
    divider.setAttribute('aria-label', 'Drag or use arrow keys to compare original and converted image');
    divider.setAttribute('aria-valuemin', '0');
    divider.setAttribute('aria-valuemax', '100');
    divider.setAttribute('aria-valuenow', String(Math.round(splitPercent)));
    dividerEl = divider;

    const handle = document.createElement('div');
    handle.className = 'compare-handle';
    handle.setAttribute('aria-hidden', 'true');
    handle.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 4L2 8l3.5 4M10.5 4L14 8l-3.5 4"/></svg>';
    divider.appendChild(handle);

    frame.append(baseImg, overlay, divider);

    const leftPill = document.createElement('div');
    leftPill.className = 'compare-pill left mono';
    leftPill.textContent = `Original · ${origFmt} · ${formatBytes(item.size)}`;

    const rightPill = document.createElement('div');
    rightPill.className = 'compare-pill right mono';
    rightPill.textContent = `Converted · ${outFmt} · ${formatBytes(outputBlob.size)}`;

    stage.append(frame, leftPill, rightPill);

    const updateFromClientX = (clientX: number): void => {
      if (!frameEl) return;
      const rect = frameEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((clientX - rect.left) / rect.width) * 100;
      setSplit(pct);
    };

    const onPointerDown = (ev: PointerEvent): void => {
      if (!splitEnabled || !frameEl) return;
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      isDragging = true;
      frameEl.setPointerCapture(ev.pointerId);
      updateFromClientX(ev.clientX);
    };

    const onPointerMove = (ev: PointerEvent): void => {
      if (!isDragging || !splitEnabled) return;
      updateFromClientX(ev.clientX);
    };

    const onPointerUp = (ev: PointerEvent): void => {
      if (!isDragging) return;
      isDragging = false;
      if (frameEl && frameEl.hasPointerCapture(ev.pointerId)) {
        frameEl.releasePointerCapture(ev.pointerId);
      }
    };

    frame.addEventListener('pointerdown', onPointerDown);
    frame.addEventListener('pointermove', onPointerMove);
    frame.addEventListener('pointerup', onPointerUp);
    frame.addEventListener('pointercancel', onPointerUp);
  };

  if ((item.outputMime || outputBlob.type || '').toLowerCase() === 'application/pdf') {
    const iframe = document.createElement('iframe');
    iframe.src = outputUrl;
    iframe.title = item.outputName || 'PDF preview';
    iframe.style.width = '100%';
    iframe.style.height = '64vh';
    iframe.style.border = 'none';
    iframe.style.background = 'var(--bg-surface)';
    stage.replaceChildren(iframe);
  } else {
    renderSplitView();
  }

  // ---- Footer ----
  const foot = document.createElement('div');
  foot.className = 'modal-foot';

  const statsGroup = document.createElement('div');
  statsGroup.style.display = 'flex';
  statsGroup.style.alignItems = 'center';
  statsGroup.style.gap = '10px';
  statsGroup.style.flexWrap = 'wrap';

  const origDimText =
    item.width && item.height ? `${item.width} × ${item.height}` : 'Unknown dims';
  const outDimText =
    item.outputWidth && item.outputHeight
      ? `${item.outputWidth} × ${item.outputHeight} px`
      : origDimText;

  const dimsSpan = document.createElement('span');
  dimsSpan.className = 'mono';
  dimsSpan.textContent =
    item.width &&
    item.height &&
    item.outputWidth &&
    item.outputHeight &&
    (item.width !== item.outputWidth || item.height !== item.outputHeight)
      ? `${origDimText} → ${outDimText}`
      : outDimText;

  const sep1 = document.createElement('span');
  sep1.textContent = '·';
  sep1.style.opacity = '0.45';

  const sizeSpan = document.createElement('span');
  sizeSpan.className = 'mono';
  sizeSpan.textContent = `${formatBytes(item.size)} → ${formatBytes(outputBlob.size)}`;

  const deltaBadge = document.createElement('span');
  deltaBadge.className = delta.isSavings ? 'badge badge-savings mono' : 'badge mono';
  deltaBadge.textContent = delta.label;

  const sep2 = document.createElement('span');
  sep2.textContent = '·';
  sep2.style.opacity = '0.45';

  const codecSpan = document.createElement('span');
  codecSpan.textContent = item.codecUsed || outFmt;

  statsGroup.append(dimsSpan, sep1, sizeSpan, deltaBadge, sep2, codecSpan);

  const footActions = document.createElement('div');
  footActions.style.display = 'flex';
  footActions.style.alignItems = 'center';
  footActions.style.gap = '8px';

  if (splitEnabled) {
    const hintSpan = document.createElement('span');
    hintSpan.style.fontSize = '11.5px';
    hintSpan.style.color = 'var(--text-muted)';
    hintSpan.textContent = 'Drag or ←/→ keys';
    footActions.appendChild(hintSpan);
  }

  const downloadBtn = document.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.id = 'compare-download-btn';
  downloadBtn.className = 'btn btn-dark btn-sm';
  downloadBtn.textContent = `Download ${outFmt}`;
  downloadBtn.addEventListener('click', () => {
    const fileName = item.outputName || `${item.name}.${outFmt.toLowerCase()}`;
    triggerBlobDownload(outputUrl, fileName);
  });

  footActions.appendChild(downloadBtn);
  foot.append(statsGroup, footActions);

  card.append(head, stage, foot);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);

  // ---- Lifecycle & Keyboard ----
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    window.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
    document.body.style.overflow = prevOverflow;
    URL.revokeObjectURL(outputUrl);
    if (originalUrl) {
      URL.revokeObjectURL(originalUrl);
    }
    if (activeCloseModal === close) {
      activeCloseModal = null;
    }
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
      return;
    }
    if (!splitEnabled) return;
    const step = ev.shiftKey ? 10 : 2;
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      setSplit(splitPercent - step);
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      setSplit(splitPercent + step);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      setSplit(0);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      setSplit(100);
    }
  };

  activeCloseModal = close;

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) {
      close();
    }
  });
  window.addEventListener('keydown', onKeyDown);

  if (dividerEl) {
    (dividerEl as HTMLDivElement).focus({ preventScroll: true });
  } else {
    closeBtn.focus({ preventScroll: true });
  }
}
