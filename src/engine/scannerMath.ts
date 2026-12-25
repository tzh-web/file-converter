/**
 * Pure TypeScript, worker-safe geometry, computer-vision edge detection,
 * Zhang & He vanishing-point aspect-ratio estimation, magnetic snap math,
 * and CPU fallback warp/filter pipeline for PixelForge's CamScanner engine.
 *
 * ZERO DOM/window references so both the main thread and `scanner.worker.ts`
 * can import this module cleanly.
 */

export interface ScanPoint {
  x: number;
  y: number;
}

/** Ordered document corner quadrilateral: [Top-Left, Top-Right, Bottom-Right, Bottom-Left]. */
export type ScanQuad = [ScanPoint, ScanPoint, ScanPoint, ScanPoint];

export type ScanFilterMode =
  | 'original'
  | 'lighten'
  | 'magic-color'
  | 'grayscale'
  | 'bw'
  | 'ink-saver';

export type ScanAspectPreset = 'auto' | 'a4' | 'letter' | 'id-card';

export type ScanExportQuality = 'compact' | 'print' | 'max';

export interface ScanEnhanceSettings {
  filter: ScanFilterMode;
  /** User contrast adjustment in `-50..50` (default `0`). */
  contrast: number;
  /** User brightness adjustment in `-50..50` (default `0`). */
  brightness: number;
  /** Text sharpening amount in `0..100` (default `35`). */
  sharpen: number;
  aspectPreset: ScanAspectPreset;
}

export const DEFAULT_SCAN_SETTINGS: ScanEnhanceSettings = {
  filter: 'magic-color',
  contrast: 0,
  brightness: 0,
  sharpen: 35,
  aspectPreset: 'auto',
};

export interface ScanEdgeSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  strength: number;
}

export interface QuadDetectionResult {
  quad: ScanQuad;
  confidence: number;
  edges: ScanEdgeSegment[];
}

export const FULL_FRAME_QUAD: ScanQuad = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 },
];

export const DEFAULT_INSET_QUAD: ScanQuad = [
  { x: 0.06, y: 0.06 },
  { x: 0.94, y: 0.06 },
  { x: 0.94, y: 0.94 },
  { x: 0.06, y: 0.94 },
];

export const SCAN_FILTER_ORDER: ScanFilterMode[] = [
  'original',
  'lighten',
  'magic-color',
  'grayscale',
  'bw',
  'ink-saver',
];

export const SCAN_FILTER_META: Record<
  ScanFilterMode,
  { label: string; shortLabel: string; desc: string; index: number }
> = {
  original: {
    label: 'Original',
    shortLabel: 'Orig',
    desc: 'Natural photo',
    index: 0,
  },
  lighten: {
    label: 'Lighten / Docs',
    shortLabel: 'Light',
    desc: 'Soft shadow lift',
    index: 1,
  },
  'magic-color': {
    label: 'Magic Color',
    shortLabel: 'Magic',
    desc: 'White paper, vivid ink',
    index: 2,
  },
  grayscale: {
    label: 'Grayscale',
    shortLabel: 'Gray',
    desc: 'Clean monochrome',
    index: 3,
  },
  bw: {
    label: 'Crisp B&W',
    shortLabel: 'B&W',
    desc: 'Sharp adaptive text',
    index: 4,
  },
  'ink-saver': {
    label: 'Ink Saver',
    shortLabel: 'Eco',
    desc: 'Print-ready light fill',
    index: 5,
  },
};

export const SCAN_QUALITY_MAX_EDGE: Record<ScanExportQuality, number> = {
  compact: 1600,
  print: 2400,
  max: 3200,
};

export const SCAN_QUALITY_JPEG: Record<ScanExportQuality, number> = {
  compact: 0.78,
  print: 0.88,
  max: 0.94,
};

function clamp(v: number, min: number, max: number): number {
  return v <= min ? min : v >= max ? max : v;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : v;
}

/** Creates a deep copy of a ScanQuad so shared constants are never mutated. */
export function cloneQuad(quad: ScanQuad): ScanQuad {
  return [
    { x: quad[0].x, y: quad[0].y },
    { x: quad[1].x, y: quad[1].y },
    { x: quad[2].x, y: quad[2].y },
    { x: quad[3].x, y: quad[3].y },
  ];
}

export function cloneSettings(settings: ScanEnhanceSettings): ScanEnhanceSettings {
  return {
    filter: settings.filter,
    contrast: settings.contrast,
    brightness: settings.brightness,
    sharpen: settings.sharpen,
    aspectPreset: settings.aspectPreset,
  };
}

export function quadShoelaceArea(quad: ScanQuad): number {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum * 0.5;
}

/**
 * Validates that a normalized quad lies inside `[0, 1]`, is strictly convex with
 * clockwise winding in screen space (y-down), covers at least 1% area, and has
 * every edge length >= 4% of the frame.
 */
export function isValidQuad(quad: ScanQuad): boolean {
  for (let i = 0; i < 4; i++) {
    const p = quad[i];
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
    if (p.x < -1e-6 || p.x > 1 + 1e-6 || p.y < -1e-6 || p.y > 1 + 1e-6) return false;
  }

  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];

    const edgeLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (edgeLen < 0.04) return false;

    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const bcx = c.x - b.x;
    const bcy = c.y - b.y;
    const cross = abx * bcy - aby * bcx;
    if (cross <= 1e-6) return false;
  }

  return quadShoelaceArea(quad) >= 0.01;
}

/**
 * Rotates a normalized quad 90 degrees clockwise `(x, y) -> (1 - y, x)` and shifts
 * vertex indices `[q[3], q[0], q[1], q[2]]` so `[TL, TR, BR, BL]` order is preserved.
 */
export function rotateQuad90CW(quad: ScanQuad): ScanQuad {
  const rot = (p: ScanPoint): ScanPoint => ({
    x: clamp(1 - p.y, 0, 1),
    y: clamp(p.x, 0, 1),
  });
  return [rot(quad[3]), rot(quad[0]), rot(quad[1]), rot(quad[2])];
}

// ---- Zhang & He (2007) Vanishing-Point Aspect-Ratio Rectification ----

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function dot3(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

/**
 * Estimates the true physical width/height aspect ratio of a perspective-projected
 * planar rectangle using Zhang & He single-view geometry, clamped safely relative
 * to the naive Euclidean edge ratio.
 */
export function estimatePerspectiveAspectRatio(
  quad: ScanQuad,
  srcW: number,
  srcH: number,
): number {
  const w = Math.max(1, srcW);
  const h = Math.max(1, srcH);

  const tl = { x: quad[0].x * w, y: quad[0].y * h };
  const tr = { x: quad[1].x * w, y: quad[1].y * h };
  const br = { x: quad[2].x * w, y: quad[2].y * h };
  const bl = { x: quad[3].x * w, y: quad[3].y * h };

  const topLen = Math.hypot(tr.x - tl.x, tr.y - tl.y);
  const botLen = Math.hypot(br.x - bl.x, br.y - bl.y);
  const leftLen = Math.hypot(bl.x - tl.x, bl.y - tl.y);
  const rightLen = Math.hypot(br.x - tr.x, br.y - tr.y);
  const naiveRatio = ((topLen + botLen) * 0.5) / Math.max(1, (leftLen + rightLen) * 0.5);

  const cx = w * 0.5;
  const cy = h * 0.5;
  const m1: Vec3 = { x: tl.x - cx, y: tl.y - cy, z: 1 };
  const m2: Vec3 = { x: tr.x - cx, y: tr.y - cy, z: 1 };
  const m3: Vec3 = { x: bl.x - cx, y: bl.y - cy, z: 1 };
  const m4: Vec3 = { x: br.x - cx, y: br.y - cy, z: 1 };

  let ratio = naiveRatio;
  const denom2 = dot3(cross3(m2, m4), m3);
  const denom3 = dot3(cross3(m3, m4), m2);

  if (Math.abs(denom2) > 1e-6 && Math.abs(denom3) > 1e-6) {
    const k2 = dot3(cross3(m1, m4), m3) / denom2;
    const k3 = dot3(cross3(m1, m4), m2) / denom3;

    if (Number.isFinite(k2) && Number.isFinite(k3)) {
      const n2: Vec3 = {
        x: k2 * m2.x - m1.x,
        y: k2 * m2.y - m1.y,
        z: k2 - 1,
      };
      const n3: Vec3 = {
        x: k3 * m3.x - m1.x,
        y: k3 * m3.y - m1.y,
        z: k3 - 1,
      };

      const diag = Math.hypot(w, h);
      let f = 0.85 * diag;
      const nzProd = n2.z * n3.z;
      if (Math.abs(nzProd) > 1e-6) {
        const fSq = -(n2.x * n3.x + n2.y * n3.y) / nzProd;
        const minFSq = (0.35 * diag) * (0.35 * diag);
        const maxFSq = (4.0 * diag) * (4.0 * diag);
        if (Number.isFinite(fSq) && fSq >= minFSq && fSq <= maxFSq) {
          f = Math.sqrt(fSq);
        }
      }

      const num = n2.x * n2.x + n2.y * n2.y + f * f * n2.z * n2.z;
      const den = n3.x * n3.x + n3.y * n3.y + f * f * n3.z * n3.z;
      if (Number.isFinite(num) && Number.isFinite(den) && num > 1e-6 && den > 1e-6) {
        ratio = Math.sqrt(num / den);
      }
    }
  }

  const minBound = Math.max(0.15, naiveRatio * 0.35);
  const maxBound = Math.min(6.5, naiveRatio * 2.85);
  if (!Number.isFinite(ratio)) return clamp(naiveRatio, 0.15, 6.5);
  return clamp(ratio, minBound, maxBound);
}

export function resolveTargetAspectRatio(
  quad: ScanQuad,
  srcW: number,
  srcH: number,
  preset: ScanAspectPreset,
): number {
  const autoRatio = estimatePerspectiveAspectRatio(quad, srcW, srcH);
  if (preset === 'a4') {
    return autoRatio > 1.02 ? 297 / 210 : 210 / 297;
  }
  if (preset === 'letter') {
    return autoRatio > 1.02 ? 11 / 8.5 : 8.5 / 11;
  }
  if (preset === 'id-card') {
    return autoRatio >= 0.95 ? 85.6 / 53.98 : 53.98 / 85.6;
  }
  return autoRatio;
}

export function computeRectifiedDimensions(
  quad: ScanQuad,
  srcW: number,
  srcH: number,
  preset: ScanAspectPreset,
  maxOutputEdge: number,
): { width: number; height: number } {
  const ratio = resolveTargetAspectRatio(quad, srcW, srcH, preset);

  const maxX = Math.max(1, srcW);
  const maxY = Math.max(1, srcH);
  const topLen = Math.hypot((quad[1].x - quad[0].x) * maxX, (quad[1].y - quad[0].y) * maxY);
  const botLen = Math.hypot((quad[2].x - quad[3].x) * maxX, (quad[2].y - quad[3].y) * maxY);
  const leftLen = Math.hypot((quad[3].x - quad[0].x) * maxX, (quad[3].y - quad[0].y) * maxY);
  const rightLen = Math.hypot((quad[2].x - quad[1].x) * maxX, (quad[2].y - quad[1].y) * maxY);

  const maxSpanW = Math.max(topLen, botLen);
  const maxSpanH = Math.max(leftLen, rightLen);

  let rawW: number;
  let rawH: number;
  if (ratio >= 1) {
    rawW = Math.max(maxSpanW, maxSpanH * ratio);
    rawH = rawW / ratio;
  } else {
    rawH = Math.max(maxSpanH, maxSpanW / ratio);
    rawW = rawH * ratio;
  }

  const longest = Math.max(rawW, rawH, 1);
  const capScale = maxOutputEdge > 0 && longest > maxOutputEdge ? maxOutputEdge / longest : 1;

  return {
    width: Math.max(32, Math.round(rawW * capScale)),
    height: Math.max(32, Math.round(rawH * capScale)),
  };
}

// ---- Normalized Homography Solver ----

/**
 * Solves a 3x3 projective homography `H` (row-major length 9, `H[8] = 1`) mapping
 * normalized destination `(u, v) in [0, 1]^2` -> normalized source `quad[0..3]`.
 * Falls back to the identity matrix if degenerate.
 */
export function solveNormalizedHomography(quad: ScanQuad): Float64Array {
  const dstPts: ScanQuad = FULL_FRAME_QUAD;
  const mat: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const u = dstPts[i].x;
    const v = dstPts[i].y;
    const x = quad[i].x;
    const y = quad[i].y;
    mat.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    mat.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }

  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(mat[col][col]);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(mat[row][col]);
      if (val > pivotAbs) {
        pivotAbs = val;
        pivotRow = row;
      }
    }

    if (pivotAbs < 1e-12) {
      return new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    }

    if (pivotRow !== col) {
      const tmp = mat[col];
      mat[col] = mat[pivotRow];
      mat[pivotRow] = tmp;
    }

    const pivot = mat[col][col];
    for (let j = col; j <= n; j++) {
      mat[col][j] /= pivot;
    }

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = mat[row][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        mat[row][j] -= factor * mat[col][j];
      }
    }
  }

  const h = new Float64Array(9);
  for (let i = 0; i < 8; i++) {
    h[i] = mat[i][8];
  }
  h[8] = 1;
  return h;
}

// ---- Magnetic Edge & Corner Snap ----

function intersectLines(
  a: ScanEdgeSegment,
  b: ScanEdgeSegment,
): ScanPoint | null {
  const dax = a.x2 - a.x1;
  const day = a.y2 - a.y1;
  const dbx = b.x2 - b.x1;
  const dby = b.y2 - b.y1;
  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) < 1e-6) return null;

  const la = Math.hypot(dax, day);
  const lb = Math.hypot(dbx, dby);
  const sinAngle = Math.abs(denom) / Math.max(1e-6, la * lb);
  if (sinAngle < 0.25) return null; // Avoid near-parallel blow-ups

  const t = ((b.x1 - a.x1) * dby - (b.y1 - a.y1) * dbx) / denom;
  return { x: a.x1 + t * dax, y: a.y1 + t * day };
}

function projectPointToSegment(
  pt: ScanPoint,
  seg: ScanEdgeSegment,
): { point: ScanPoint; dist: number } {
  const dx = seg.x2 - seg.x1;
  const dy = seg.y2 - seg.y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) {
    return {
      point: { x: seg.x1, y: seg.y1 },
      dist: Math.hypot(pt.x - seg.x1, pt.y - seg.y1),
    };
  }
  const t = clamp(((pt.x - seg.x1) * dx + (pt.y - seg.y1) * dy) / lenSq, -0.1, 1.1);
  const projX = seg.x1 + t * dx;
  const projY = seg.y1 + t * dy;
  return {
    point: { x: projX, y: projY },
    dist: Math.hypot(pt.x - projX, pt.y - projY),
  };
}

/**
 * Magnetically snaps a dragged corner point toward nearby strong document edge
 * intersections first, then nearest strong edge line projection.
 */
export function snapCornerToEdges(
  pt: ScanPoint,
  edges: ScanEdgeSegment[],
  threshold = 0.022,
): { point: ScanPoint; snapped: boolean } {
  if (edges.length === 0) return { point: pt, snapped: false };

  const interThresh = threshold * 1.3;
  let bestInter: ScanPoint | null = null;
  let bestInterDist = interThresh;

  const limit = Math.min(edges.length, 16);
  for (let i = 0; i < limit; i++) {
    for (let j = i + 1; j < limit; j++) {
      const hit = intersectLines(edges[i], edges[j]);
      if (!hit) continue;
      if (hit.x < 0 || hit.x > 1 || hit.y < 0 || hit.y > 1) continue;
      const d = Math.hypot(pt.x - hit.x, pt.y - hit.y);
      if (d < bestInterDist) {
        bestInterDist = d;
        bestInter = hit;
      }
    }
  }

  if (bestInter) {
    return {
      point: { x: clamp(bestInter.x, 0, 1), y: clamp(bestInter.y, 0, 1) },
      snapped: true,
    };
  }

  let bestProj: ScanPoint | null = null;
  let bestProjDist = threshold;
  for (let i = 0; i < edges.length; i++) {
    const p = projectPointToSegment(pt, edges[i]);
    if (p.dist < bestProjDist) {
      bestProjDist = p.dist;
      bestProj = p.point;
    }
  }

  if (bestProj) {
    return {
      point: { x: clamp(bestProj.x, 0, 1), y: clamp(bestProj.y, 0, 1) },
      snapped: true,
    };
  }

  return { point: pt, snapped: false };
}

/**
 * Shifts an entire quad edge (`edgeIndex` connecting `quad[i]` and `quad[(i+1)%4]`)
 * parallel to itself along its normal, with optional magnetic alignment to parallel
 * detected document edges.
 */
export function moveAndSnapEdgeMidpoint(
  quad: ScanQuad,
  edgeIndex: number,
  pointerPt: ScanPoint,
  edges: ScanEdgeSegment[],
  snapThreshold = 0.02,
): { quad: ScanQuad; snapped: boolean } {
  const iA = ((edgeIndex % 4) + 4) % 4;
  const iB = (iA + 1) % 4;
  const a = quad[iA];
  const b = quad[iB];

  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return { quad, snapped: false };

  const tx = dx / len;
  const ty = dy / len;
  const nx = -ty;
  const ny = tx;

  const midX = (a.x + b.x) * 0.5;
  const midY = (a.y + b.y) * 0.5;
  let shift = (pointerPt.x - midX) * nx + (pointerPt.y - midY) * ny;

  let snapped = false;
  let targetShift = shift;
  let bestPerpDist = snapThreshold;
  const cosMaxAngle = Math.cos((7 * Math.PI) / 180);

  if (edges.length > 0) {
    const shiftedMidX = midX + shift * nx;
    const shiftedMidY = midY + shift * ny;

    for (const seg of edges) {
      const sdx = seg.x2 - seg.x1;
      const sdy = seg.y2 - seg.y1;
      const slen = Math.hypot(sdx, sdy);
      if (slen < 0.05) continue;

      const dot = Math.abs((sdx / slen) * tx + (sdy / slen) * ty);
      if (dot < cosMaxAngle) continue;

      const segMidX = (seg.x1 + seg.x2) * 0.5;
      const segMidY = (seg.y1 + seg.y2) * 0.5;
      const perp = (segMidX - shiftedMidX) * nx + (segMidY - shiftedMidY) * ny;
      const absPerp = Math.abs(perp);
      if (absPerp < bestPerpDist) {
        bestPerpDist = absPerp;
        targetShift = shift + perp;
        snapped = true;
      }
    }
  }

  // Clamp shift so both shifted endpoints remain within [0, 1]^2
  let minShift = -Infinity;
  let maxShift = Infinity;
  const boundPoint = (p: ScanPoint): void => {
    if (Math.abs(nx) > 1e-6) {
      const s0 = (0 - p.x) / nx;
      const s1 = (1 - p.x) / nx;
      minShift = Math.max(minShift, Math.min(s0, s1));
      maxShift = Math.min(maxShift, Math.max(s0, s1));
    }
    if (Math.abs(ny) > 1e-6) {
      const s0 = (0 - p.y) / ny;
      const s1 = (1 - p.y) / ny;
      minShift = Math.max(minShift, Math.min(s0, s1));
      maxShift = Math.min(maxShift, Math.max(s0, s1));
    }
  };
  boundPoint(a);
  boundPoint(b);

  if (minShift <= maxShift) {
    if (targetShift < minShift || targetShift > maxShift) {
      targetShift = clamp(targetShift, minShift, maxShift);
      snapped = false;
    }
  } else {
    return { quad, snapped: false };
  }

  const candidate = cloneQuad(quad);
  candidate[iA] = {
    x: clamp(a.x + targetShift * nx, 0, 1),
    y: clamp(a.y + targetShift * ny, 0, 1),
  };
  candidate[iB] = {
    x: clamp(b.x + targetShift * nx, 0, 1),
    y: clamp(b.y + targetShift * ny, 0, 1),
  };

  if (!isValidQuad(candidate)) {
    return { quad, snapped: false };
  }
  return { quad: candidate, snapped };
}

// ---- Multi-Cue Document Quad Detector ----

function gaussianBlur5(src: Float32Array, w: number, h: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  // Horizontal pass [1, 4, 6, 4, 1] / 16
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const x0 = x - 2 > 0 ? x - 2 : 0;
      const x1 = x - 1 > 0 ? x - 1 : 0;
      const x3 = x + 1 < w - 1 ? x + 1 : w - 1;
      const x4 = x + 2 < w - 1 ? x + 2 : w - 1;
      tmp[row + x] =
        (src[row + x0] +
          4 * src[row + x1] +
          6 * src[row + x] +
          4 * src[row + x3] +
          src[row + x4]) *
        0.0625;
    }
  }
  // Vertical pass
  for (let y = 0; y < h; y++) {
    const y0 = (y - 2 > 0 ? y - 2 : 0) * w;
    const y1 = (y - 1 > 0 ? y - 1 : 0) * w;
    const y2 = y * w;
    const y3 = (y + 1 < h - 1 ? y + 1 : h - 1) * w;
    const y4 = (y + 2 < h - 1 ? y + 2 : h - 1) * w;
    for (let x = 0; x < w; x++) {
      dst[y2 + x] =
        (tmp[y0 + x] + 4 * tmp[y1 + x] + 6 * tmp[y2 + x] + 4 * tmp[y3 + x] + tmp[y4 + x]) *
        0.0625;
    }
  }
  return dst;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function percentileOf(values: Float32Array, pct: number): number {
  const sampleStep = Math.max(1, Math.floor(values.length / 4096));
  const arr: number[] = [];
  for (let i = 0; i < values.length; i += sampleStep) {
    arr.push(values[i]);
  }
  arr.sort((a, b) => a - b);
  if (arr.length === 0) return 0;
  const idx = clamp(Math.floor(arr.length * pct), 0, arr.length - 1);
  return arr[idx];
}

function convexHull(pts: ScanPoint[]): ScanPoint[] {
  if (pts.length <= 3) return pts.slice();
  const sorted = pts.slice().sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const cross = (o: ScanPoint, a: ScanPoint, b: ScanPoint): number =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: ScanPoint[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: ScanPoint[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Ensures 4 corners are ordered clockwise `[TL, TR, BR, BL]`. */
function orderQuadCorners(pts: ScanPoint[]): ScanQuad | null {
  if (pts.length !== 4) return null;
  let cx = 0;
  let cy = 0;
  for (const p of pts) {
    cx += p.x;
    cy += p.y;
  }
  cx *= 0.25;
  cy *= 0.25;

  const sorted = pts
    .slice()
    .sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));

  // Rotate so the top-left-most vertex (smallest x + y) is index 0
  let tlIdx = 0;
  let bestSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = sorted[i].x + sorted[i].y;
    if (s < bestSum) {
      bestSum = s;
      tlIdx = i;
    }
  }

  const ordered: ScanQuad = [
    sorted[tlIdx],
    sorted[(tlIdx + 1) % 4],
    sorted[(tlIdx + 2) % 4],
    sorted[(tlIdx + 3) % 4],
  ];
  return isValidQuad(ordered) ? ordered : null;
}

function pointToLineDist(p: ScanPoint, a: ScanPoint, b: ScanPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
}

function simplifyHullToQuad(hull: ScanPoint[]): ScanQuad | null {
  if (hull.length < 4) return null;
  if (hull.length === 4) return orderQuadCorners(hull);

  // Strategy 1: Subsample hull if large and find max-area inscribed 4-gon
  let work = hull;
  if (hull.length > 28) {
    const step = hull.length / 28;
    work = [];
    for (let i = 0; i < 28; i++) {
      work.push(hull[Math.floor(i * step)]);
    }
  }

  const n = work.length;
  let bestArea = 0;
  let bestQuadPts: ScanPoint[] | null = null;
  // Greedy corner refinement from extreme diagonals for O(n^2) speed
  const extremes = [0, 0, 0, 0];
  let minSum = Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = work[i];
    const s = p.x + p.y;
    const d = p.x - p.y;
    if (s < minSum) {
      minSum = s;
      extremes[0] = i;
    }
    if (d > maxDiff) {
      maxDiff = d;
      extremes[1] = i;
    }
    if (s > maxSum) {
      maxSum = s;
      extremes[2] = i;
    }
    if (d < minDiff) {
      minDiff = d;
      extremes[3] = i;
    }
  }

  const indices = Array.from(new Set(extremes)).sort((a, b) => a - b);
  while (indices.length < 4 && indices.length < n) {
    // Split the hull arc whose point has greatest distance from its chord
    let bestPtIdx = -1;
    let bestDist = -1;
    for (let k = 0; k < indices.length; k++) {
      const i0 = indices[k];
      const i1 = indices[(k + 1) % indices.length];
      let cur = (i0 + 1) % n;
      while (cur !== i1) {
        const d = pointToLineDist(work[cur], work[i0], work[i1]);
        if (d > bestDist) {
          bestDist = d;
          bestPtIdx = cur;
        }
        cur = (cur + 1) % n;
      }
    }
    if (bestPtIdx === -1) break;
    indices.push(bestPtIdx);
    indices.sort((a, b) => a - b);
  }

  if (indices.length === 4) {
    // Alternating hill-climb to maximize inscribed 4-gon area
    let improved = true;
    for (let iter = 0; iter < 6 && improved; iter++) {
      improved = false;
      for (let k = 0; k < 4; k++) {
        const prev = indices[(k + 3) % 4];
        const next = indices[(k + 1) % 4];
        let bestIdx = indices[k];
        let localMax = 0;

        let cur = (prev + 1) % n;
        while (cur !== next) {
          const test = indices.slice();
          test[k] = cur;
          const p0 = work[test[0]];
          const p1 = work[test[1]];
          const p2 = work[test[2]];
          const p3 = work[test[3]];
          const area = Math.abs(
            0.5 *
              (p0.x * p1.y -
                p1.x * p0.y +
                p1.x * p2.y -
                p2.x * p1.y +
                p2.x * p3.y -
                p3.x * p2.y +
                p3.x * p0.y -
                p0.x * p3.y),
          );
          if (area > localMax) {
            localMax = area;
            bestIdx = cur;
          }
          cur = (cur + 1) % n;
        }

        if (bestIdx !== indices[k] && localMax > bestArea * 1.0001) {
          indices[k] = bestIdx;
          bestArea = localMax;
          improved = true;
        }
      }
    }

    bestQuadPts = [work[indices[0]], work[indices[1]], work[indices[2]], work[indices[3]]];
    const ordered = orderQuadCorners(bestQuadPts);
    if (ordered) return ordered;
  }

  return null;
}

function morphClose3x3(mask: Uint8Array, w: number, h: number): Uint8Array {
  const dilated = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      let on = 0;
      for (let dy = -1; dy <= 1 && !on; dy++) {
        const nr = (y + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (mask[nr + x + dx]) {
            on = 1;
            break;
          }
        }
      }
      dilated[row + x] = on;
    }
  }
  const eroded = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      let all = 1;
      for (let dy = -1; dy <= 1 && all; dy++) {
        const nr = (y + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dilated[nr + x + dx]) {
            all = 0;
            break;
          }
        }
      }
      eroded[row + x] = all;
    }
  }
  return eroded;
}

function largestComponentHull(
  mask: Uint8Array,
  w: number,
  h: number,
  minAreaFrac: number,
  maxAreaFrac: number,
): ScanPoint[] | null {
  const labels = new Int32Array(w * h);
  const stack = new Int32Array(w * h);
  let bestCount = 0;
  let bestLabel = -1;
  let nextLabel = 1;
  const total = w * h;

  for (let i = 0; i < total; i++) {
    if (!mask[i] || labels[i]) continue;
    const label = nextLabel++;
    let top = 0;
    stack[top++] = i;
    labels[i] = label;
    let count = 0;

    while (top > 0) {
      const idx = stack[--top];
      count++;
      const x = idx % w;
      const y = (idx - x) / w;

      if (x > 0 && mask[idx - 1] && !labels[idx - 1]) {
        labels[idx - 1] = label;
        stack[top++] = idx - 1;
      }
      if (x < w - 1 && mask[idx + 1] && !labels[idx + 1]) {
        labels[idx + 1] = label;
        stack[top++] = idx + 1;
      }
      if (y > 0 && mask[idx - w] && !labels[idx - w]) {
        labels[idx - w] = label;
        stack[top++] = idx - w;
      }
      if (y < h - 1 && mask[idx + w] && !labels[idx + w]) {
        labels[idx + w] = label;
        stack[top++] = idx + w;
      }
    }

    const frac = count / total;
    if (frac >= minAreaFrac && frac <= maxAreaFrac && count > bestCount) {
      bestCount = count;
      bestLabel = label;
    }
  }

  if (bestLabel === -1) return null;

  // Collect boundary pixels of the winning component for fast convex hull
  const boundary: ScanPoint[] = [];
  const invW = 1 / Math.max(1, w - 1);
  const invH = 1 / Math.max(1, h - 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      if (labels[idx] !== bestLabel) continue;
      const isEdge =
        x === 0 ||
        y === 0 ||
        x === w - 1 ||
        y === h - 1 ||
        labels[idx - 1] !== bestLabel ||
        labels[idx + 1] !== bestLabel ||
        labels[idx - w] !== bestLabel ||
        labels[idx + w] !== bestLabel;
      if (isEdge) {
        boundary.push({ x: x * invW, y: y * invH });
      }
    }
  }

  return boundary.length >= 4 ? convexHull(boundary) : null;
}

function extractEdgeSegments(
  edges: Uint8Array,
  gxArr: Float32Array,
  gyArr: Float32Array,
  magArr: Float32Array,
  w: number,
  h: number,
): ScanEdgeSegment[] {
  const visited = new Uint8Array(w * h);
  const segments: ScanEdgeSegment[] = [];
  const minLen = Math.max(12, Math.round(Math.min(w, h) * 0.08));
  const invW = 1 / Math.max(1, w - 1);
  const invH = 1 / Math.max(1, h - 1);

  const neighborOffsets = [-1, 1, -w, w, -w - 1, -w + 1, w - 1, w + 1];

  for (let y = 2; y < h - 2; y++) {
    const row = y * w;
    for (let x = 2; x < w - 2; x++) {
      const seed = row + x;
      if (!edges[seed] || visited[seed]) continue;

      const smag = Math.hypot(gxArr[seed], gyArr[seed]);
      if (smag < 1e-3) continue;
      // Tangent vector perpendicular to gradient
      const t0x = -gyArr[seed] / smag;
      const t0y = gxArr[seed] / smag;

      const chainX: number[] = [];
      const chainY: number[] = [];
      const queue: number[] = [seed];
      visited[seed] = 1;
      let magSum = 0;

      while (queue.length > 0 && chainX.length < 480) {
        const idx = queue.pop()!;
        const cx = idx % w;
        const cy = (idx - cx) / w;
        chainX.push(cx);
        chainY.push(cy);
        magSum += magArr[idx];

        for (let k = 0; k < 8; k++) {
          const nIdx = idx + neighborOffsets[k];
          if (nIdx < 0 || nIdx >= w * h || !edges[nIdx] || visited[nIdx]) continue;
          const nMag = Math.hypot(gxArr[nIdx], gyArr[nIdx]);
          if (nMag < 1e-3) continue;
          const ntx = -gyArr[nIdx] / nMag;
          const nty = gxArr[nIdx] / nMag;
          const align = Math.abs(ntx * t0x + nty * t0y);
          if (align >= 0.88) {
            visited[nIdx] = 1;
            queue.push(nIdx);
          }
        }
      }

      if (chainX.length < minLen) continue;

      // Fit principal line direction using PCA / covariance of chain points
      let mx = 0;
      let my = 0;
      for (let i = 0; i < chainX.length; i++) {
        mx += chainX[i];
        my += chainY[i];
      }
      mx /= chainX.length;
      my /= chainY.length;

      let sxx = 0;
      let syy = 0;
      let sxy = 0;
      for (let i = 0; i < chainX.length; i++) {
        const dx = chainX[i] - mx;
        const dy = chainY[i] - my;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
      }
      const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      const dirX = Math.cos(theta);
      const dirY = Math.sin(theta);

      let minT = Infinity;
      let maxT = -Infinity;
      let residualSum = 0;
      for (let i = 0; i < chainX.length; i++) {
        const dx = chainX[i] - mx;
        const dy = chainY[i] - my;
        const t = dx * dirX + dy * dirY;
        const r = Math.abs(-dy * dirX + dx * dirY);
        if (t < minT) minT = t;
        if (t > maxT) maxT = t;
        residualSum += r;
      }

      const avgResidual = residualSum / chainX.length;
      if (avgResidual > 3.2) continue;

      const x1 = clamp((mx + minT * dirX) * invW, 0, 1);
      const y1 = clamp((my + minT * dirY) * invH, 0, 1);
      const x2 = clamp((mx + maxT * dirX) * invW, 0, 1);
      const y2 = clamp((my + maxT * dirY) * invH, 0, 1);
      const lenNorm = Math.hypot(x2 - x1, y2 - y1);
      if (lenNorm < 0.08) continue;

      const meanMag = magSum / chainX.length;
      segments.push({
        x1,
        y1,
        x2,
        y2,
        strength: lenNorm * meanMag,
      });
    }
  }

  segments.sort((a, b) => b.strength - a.strength);
  return segments.slice(0, 28);
}

function buildLineIntersectionCandidates(edges: ScanEdgeSegment[]): ScanQuad[] {
  const top: ScanEdgeSegment[] = [];
  const bottom: ScanEdgeSegment[] = [];
  const left: ScanEdgeSegment[] = [];
  const right: ScanEdgeSegment[] = [];

  for (const s of edges) {
    const dx = Math.abs(s.x2 - s.x1);
    const dy = Math.abs(s.y2 - s.y1);
    const mx = (s.x1 + s.x2) * 0.5;
    const my = (s.y1 + s.y2) * 0.5;

    if (dx > dy * 1.15) {
      if (my < 0.48) top.push(s);
      else if (my > 0.52) bottom.push(s);
    } else if (dy > dx * 1.15) {
      if (mx < 0.48) left.push(s);
      else if (mx > 0.52) right.push(s);
    }
  }

  const tSlice = top.slice(0, 3);
  const rSlice = right.slice(0, 3);
  const bSlice = bottom.slice(0, 3);
  const lSlice = left.slice(0, 3);

  const candidates: ScanQuad[] = [];
  for (const tSeg of tSlice) {
    for (const rSeg of rSlice) {
      const tr = intersectLines(tSeg, rSeg);
      if (!tr || tr.x < 0 || tr.x > 1 || tr.y < 0 || tr.y > 1) continue;
      for (const bSeg of bSlice) {
        const br = intersectLines(rSeg, bSeg);
        if (!br || br.x < 0 || br.x > 1 || br.y < 0 || br.y > 1) continue;
        for (const lSeg of lSlice) {
          const bl = intersectLines(bSeg, lSeg);
          const tl = intersectLines(lSeg, tSeg);
          if (!bl || !tl) continue;
          if (bl.x < 0 || bl.x > 1 || bl.y < 0 || bl.y > 1) continue;
          if (tl.x < 0 || tl.x > 1 || tl.y < 0 || tl.y > 1) continue;
          const q: ScanQuad = [tl, tr, br, bl];
          if (isValidQuad(q)) {
            candidates.push(q);
          }
        }
      }
    }
  }

  return candidates;
}

function scoreQuadCandidate(
  quad: ScanQuad,
  gxArr: Float32Array,
  gyArr: Float32Array,
  w: number,
  h: number,
  normGrad: number,
): number {
  const area = quadShoelaceArea(quad);
  if (area < 0.08 || area > 0.96) return 0;

  // Interior angle plausibility (penalize extreme skews < 38° or > 142°)
  let angleFactor = 1;
  for (let i = 0; i < 4; i++) {
    const prev = quad[(i + 3) % 4];
    const curr = quad[i];
    const next = quad[(i + 1) % 4];
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-6 || l2 < 1e-6) return 0;
    const cosA = clamp((v1x * v2x + v1y * v2y) / (l1 * l2), -1, 1);
    const deg = (Math.acos(cosA) * 180) / Math.PI;
    if (deg < 38 || deg > 142) {
      angleFactor *= 0.25;
    } else if (deg < 55 || deg > 125) {
      angleFactor *= 0.72;
    }
  }

  // Normal-aligned gradient support along all 4 edges
  const samplesPerEdge = 36;
  let totalSupport = 0;
  let edgeCoverage = 0;

  for (let e = 0; e < 4; e++) {
    const a = quad[e];
    const b = quad[(e + 1) % 4];
    const edx = b.x - a.x;
    const edy = b.y - a.y;
    const elen = Math.hypot(edx, edy);
    if (elen < 1e-6) return 0;
    const nx = -edy / elen;
    const ny = edx / elen;

    let edgeHits = 0;
    let edgeScore = 0;

    for (let s = 1; s < samplesPerEdge; s++) {
      const t = s / samplesPerEdge;
      const sx = a.x + edx * t;
      const sy = a.y + edy * t;
      const px = Math.round(sx * (w - 1));
      const py = Math.round(sy * (h - 1));

      // Search +/- 2px perpendicular for strongest normal-aligned gradient
      let localBest = 0;
      for (let off = -2; off <= 2; off++) {
        const qx = clamp(Math.round(px + nx * off), 1, w - 2);
        const qy = clamp(Math.round(py + ny * off), 1, h - 2);
        const idx = qy * w + qx;
        const alignGrad = Math.abs(gxArr[idx] * nx + gyArr[idx] * ny);
        if (alignGrad > localBest) localBest = alignGrad;
      }

      const normVal = clamp(localBest / Math.max(12, normGrad), 0, 1.35);
      edgeScore += Math.min(1, normVal);
      if (normVal >= 0.4) edgeHits++;

      // Slight penalty for blindly hugging the 1% frame border unless edge contrast is strong
      if ((sx <= 0.01 || sx >= 0.99 || sy <= 0.01 || sy >= 0.99) && normVal < 0.85) {
        edgeScore -= 0.45;
      }
    }

    const frac = samplesPerEdge - 1;
    totalSupport += Math.max(0, edgeScore / frac);
    edgeCoverage += edgeHits / frac;
  }

  const avgSupport = totalSupport * 0.25;
  const avgCoverage = edgeCoverage * 0.25;
  const areaPrior = Math.pow(area, 0.2);

  return (avgSupport * 0.65 + avgCoverage * 0.35) * angleFactor * areaPrior;
}

/**
 * Multi-cue document quadrilateral detector running cleanly on downscaled RGBA pixels
 * inside a Web Worker. Combines Gaussian-smoothed luminance + chroma Canny NMS edges,
 * paper foreground segmentation, dominant line intersections, and closed-contour hulls.
 */
export function detectDocumentQuadFromRgba(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
): QuadDetectionResult {
  if (w < 32 || h < 32) {
    return { quad: cloneQuad(DEFAULT_INSET_QUAD), confidence: 0, edges: [] };
  }

  const count = w * h;
  const lumRaw = new Float32Array(count);
  const rgRaw = new Float32Array(count);
  const byRaw = new Float32Array(count);

  for (let i = 0, p = 0; i < count; i++, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    lumRaw[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    rgRaw[i] = r - g;
    byRaw[i] = 0.5 * (r + g) - b;
  }

  const lum = gaussianBlur5(lumRaw, w, h);
  const rg = gaussianBlur5(rgRaw, w, h);
  const by = gaussianBlur5(byRaw, w, h);

  const gxL = new Float32Array(count);
  const gyL = new Float32Array(count);
  const mag = new Float32Array(count);

  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const gxl =
        -lum[idx - w - 1] +
        lum[idx - w + 1] -
        2 * lum[idx - 1] +
        2 * lum[idx + 1] -
        lum[idx + w - 1] +
        lum[idx + w + 1];
      const gyl =
        -lum[idx - w - 1] -
        2 * lum[idx - w] -
        lum[idx - w + 1] +
        lum[idx + w - 1] +
        2 * lum[idx + w] +
        lum[idx + w + 1];

      const gxrg =
        -rg[idx - w - 1] +
        rg[idx - w + 1] -
        2 * rg[idx - 1] +
        2 * rg[idx + 1] -
        rg[idx + w - 1] +
        rg[idx + w + 1];
      const gyrg =
        -rg[idx - w - 1] -
        2 * rg[idx - w] -
        rg[idx - w + 1] +
        rg[idx + w - 1] +
        2 * rg[idx + w] +
        rg[idx + w + 1];

      const gxby =
        -by[idx - w - 1] +
        by[idx - w + 1] -
        2 * by[idx - 1] +
        2 * by[idx + 1] -
        by[idx + w - 1] +
        by[idx + w + 1];
      const gyby =
        -by[idx - w - 1] -
        2 * by[idx - w] -
        by[idx - w + 1] +
        by[idx + w - 1] +
        2 * by[idx + w] +
        by[idx + w + 1];

      gxL[idx] = gxl;
      gyL[idx] = gyl;
      mag[idx] = Math.hypot(gxl, gyl) + 0.55 * Math.hypot(gxrg, gyrg) + 0.55 * Math.hypot(gxby, gyby);
    }
  }

  // 4-sector Canny Non-Maximum Suppression
  const nms = new Float32Array(count);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const m = mag[idx];
      if (m < 4) continue;

      const angle = (Math.atan2(gyL[idx], gxL[idx]) * 180) / Math.PI;
      const a = angle < 0 ? angle + 180 : angle;

      let n1 = 0;
      let n2 = 0;
      if (a < 22.5 || a >= 157.5) {
        n1 = mag[idx - 1];
        n2 = mag[idx + 1];
      } else if (a < 67.5) {
        n1 = mag[idx - w + 1];
        n2 = mag[idx + w - 1];
      } else if (a < 112.5) {
        n1 = mag[idx - w];
        n2 = mag[idx + w];
      } else {
        n1 = mag[idx - w - 1];
        n2 = mag[idx + w + 1];
      }

      if (m >= n1 && m >= n2) {
        nms[idx] = m;
      }
    }
  }

  const highThresh = clamp(percentileOf(mag, 0.88), 24, 140);
  const lowThresh = highThresh * 0.45;

  // Hysteresis thresholding
  const edgeMask = new Uint8Array(count);
  const stack = new Int32Array(count);
  let sp = 0;
  for (let i = 0; i < count; i++) {
    if (nms[i] >= highThresh) {
      edgeMask[i] = 2;
      stack[sp++] = i;
    } else if (nms[i] >= lowThresh) {
      edgeMask[i] = 1;
    }
  }

  while (sp > 0) {
    const idx = stack[--sp];
    const x = idx % w;
    const y = (idx - x) / w;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= w) continue;
        const ni = ny * w + nx;
        if (edgeMask[ni] === 1) {
          edgeMask[ni] = 2;
          stack[sp++] = ni;
        }
      }
    }
  }

  const strongEdges = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (edgeMask[i] === 2) strongEdges[i] = 1;
  }

  const edgeSegments = extractEdgeSegments(strongEdges, gxL, gyL, mag, w, h);
  const candidates: ScanQuad[] = [];

  // Candidate Family 1: Foreground paper color segmentation (center patch vs outer 3px ring)
  const centerL: number[] = [];
  const centerRG: number[] = [];
  const centerBY: number[] = [];
  const borderL: number[] = [];
  const borderRG: number[] = [];
  const borderBY: number[] = [];

  const cx0 = Math.floor(w * 0.32);
  const cx1 = Math.floor(w * 0.68);
  const cy0 = Math.floor(h * 0.32);
  const cy1 = Math.floor(h * 0.68);
  for (let y = cy0; y <= cy1; y += 3) {
    const row = y * w;
    for (let x = cx0; x <= cx1; x += 3) {
      const idx = row + x;
      centerL.push(lum[idx]);
      centerRG.push(rg[idx]);
      centerBY.push(by[idx]);
    }
  }

  for (let y = 0; y < h; y += 2) {
    const row = y * w;
    for (let x = 0; x < w; x += 2) {
      if (x >= 3 && x < w - 3 && y >= 3 && y < h - 3) continue;
      const idx = row + x;
      borderL.push(lum[idx]);
      borderRG.push(rg[idx]);
      borderBY.push(by[idx]);
    }
  }

  const cMedL = medianOf(centerL);
  const cMedRG = medianOf(centerRG);
  const cMedBY = medianOf(centerBY);
  const bMedL = medianOf(borderL);
  const bMedRG = medianOf(borderRG);
  const bMedBY = medianOf(borderBY);

  const bgDist = Math.hypot(cMedL - bMedL, 0.7 * (cMedRG - bMedRG), 0.7 * (cMedBY - bMedBY));
  if (bgDist > 22) {
    const paperMask = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const dCenter = Math.hypot(
        lum[i] - cMedL,
        0.75 * (rg[i] - cMedRG),
        0.75 * (by[i] - cMedBY),
      );
      const dBorder = Math.hypot(
        lum[i] - bMedL,
        0.75 * (rg[i] - bMedRG),
        0.75 * (by[i] - bMedBY),
      );
      if (dCenter < dBorder * 0.92) {
        paperMask[i] = 1;
      }
    }
    const closed = morphClose3x3(paperMask, w, h);
    const paperHull = largestComponentHull(closed, w, h, 0.1, 0.94);
    if (paperHull) {
      const q = simplifyHullToQuad(paperHull);
      if (q) candidates.push(q);
    }
  }

  // Candidate Family 2: Dominant edge line intersections
  const lineQuads = buildLineIntersectionCandidates(edgeSegments);
  for (const lq of lineQuads) {
    candidates.push(lq);
  }

  // Candidate Family 3: Closed Canny edge contour hull
  const closedEdges = morphClose3x3(strongEdges, w, h);
  const edgeHull = largestComponentHull(closedEdges, w, h, 0.08, 0.95);
  if (edgeHull) {
    const q = simplifyHullToQuad(edgeHull);
    if (q) candidates.push(q);
  }

  let bestQuad: ScanQuad = cloneQuad(DEFAULT_INSET_QUAD);
  let bestScore = 0;

  for (const q of candidates) {
    const score = scoreQuadCandidate(q, gxL, gyL, w, h, highThresh * 0.65);
    if (score > bestScore) {
      bestScore = score;
      bestQuad = q;
    }
  }

  if (bestScore < 0.2) {
    return {
      quad: cloneQuad(DEFAULT_INSET_QUAD),
      confidence: 0,
      edges: edgeSegments,
    };
  }

  return {
    quad: bestQuad,
    confidence: clamp(bestScore, 0, 1),
    edges: edgeSegments,
  };
}

// ---- CPU Fallback: Homography Warp + Morphological Illumination + 6 Filters ----

const GAUSS13_WEIGHTS = [
  0.032, 0.049, 0.068, 0.088, 0.104, 0.114, 0.118, 0.114, 0.104, 0.088, 0.068, 0.049, 0.032,
];

function buildIlluminationMapCpu(
  warped: Uint8ClampedArray,
  outW: number,
  outH: number,
): { bg: Float32Array; bw: number; bh: number } {
  const bw = Math.max(4, Math.ceil(outW / 4));
  const bh = Math.max(4, Math.ceil(outH / 4));
  const base = new Float32Array(bw * bh);

  // Downsample using local max luminance to reject dark text strokes
  for (let by = 0; by < bh; by++) {
    const y0 = by * 4;
    const y1 = Math.min(outH, y0 + 4);
    for (let bx = 0; bx < bw; bx++) {
      const x0 = bx * 4;
      const x1 = Math.min(outW, x0 + 4);
      let maxLum = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * outW + x0) << 2;
        for (let x = x0; x < x1; x++) {
          const lum = 0.299 * warped[p] + 0.587 * warped[p + 1] + 0.114 * warped[p + 2];
          if (lum > maxLum) maxLum = lum;
          p += 4;
        }
      }
      base[by * bw + bx] = maxLum / 255;
    }
  }

  // Horizontal morphological-biased 13-tap Gaussian
  const passH = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    const row = y * bw;
    for (let x = 0; x < bw; x++) {
      let acc = 0;
      let wSum = 0;
      for (let k = -6; k <= 6; k++) {
        const w = GAUSS13_WEIGHTS[k + 6];
        const xA = clamp(x + k * 2, 0, bw - 1);
        const xB = clamp(x + k * 2 + 1, 0, bw - 1);
        const v = Math.max(base[row + xA], base[row + xB]);
        acc += v * w;
        wSum += w;
      }
      passH[row + x] = acc / wSum;
    }
  }

  // Vertical morphological-biased 13-tap Gaussian
  const passV = new Float32Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let acc = 0;
      let wSum = 0;
      for (let k = -6; k <= 6; k++) {
        const w = GAUSS13_WEIGHTS[k + 6];
        const yA = clamp(y + k * 2, 0, bh - 1);
        const yB = clamp(y + k * 2 + 1, 0, bh - 1);
        const v = Math.max(passH[yA * bw + x], passH[yB * bw + x]);
        acc += v * w;
        wSum += w;
      }
      passV[y * bw + x] = Math.max(0.12, acc / wSum);
    }
  }

  return { bg: passV, bw, bh };
}

function sampleIllumBilinear(
  bg: Float32Array,
  bw: number,
  bh: number,
  u: number,
  v: number,
): number {
  const fx = clamp(u * (bw - 1), 0, bw - 1);
  const fy = clamp(v * (bh - 1), 0, bh - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = x0 < bw - 1 ? x0 + 1 : x0;
  const y1 = y0 < bh - 1 ? y0 + 1 : y0;
  const tx = fx - x0;
  const ty = fy - y0;
  const top = bg[y0 * bw + x0] * (1 - tx) + bg[y0 * bw + x1] * tx;
  const bot = bg[y1 * bw + x0] * (1 - tx) + bg[y1 * bw + x1] * tx;
  return top * (1 - ty) + bot * ty;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / Math.max(1e-6, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Pure-TS CPU fallback matching the WebGL2 4-pass shader pipeline:
 * Zhang & He aspect-ratio rectification, bilinear homography warp,
 * quarter-res morphological-Gaussian shadow removal, 5-tap unsharp mask,
 * and all 6 CamScanner filter modes.
 */
export function warpAndEnhanceCpu(
  srcRgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  quad: ScanQuad,
  settings: ScanEnhanceSettings,
  maxOutputEdge: number,
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const { width: outW, height: outH } = computeRectifiedDimensions(
    quad,
    srcW,
    srcH,
    settings.aspectPreset,
    maxOutputEdge,
  );
  const hMat = solveNormalizedHomography(quad);
  const maxX = Math.max(0, srcW - 1);
  const maxY = Math.max(0, srcH - 1);

  const warped = new Uint8ClampedArray(outW * outH * 4);
  const h0 = hMat[0];
  const h1 = hMat[1];
  const h2 = hMat[2];
  const h3 = hMat[3];
  const h4 = hMat[4];
  const h5 = hMat[5];
  const h6 = hMat[6];
  const h7 = hMat[7];

  const invOutW = outW > 1 ? 1 / (outW - 1) : 0;
  const invOutH = outH > 1 ? 1 / (outH - 1) : 0;

  let dstIdx = 0;
  for (let py = 0; py < outH; py++) {
    const v = py * invOutH;
    const rowX = h1 * v + h2;
    const rowY = h4 * v + h5;
    const rowW = h7 * v + 1;

    for (let px = 0; px < outW; px++) {
      const u = px * invOutW;
      const denom = h6 * u + rowW;
      const sx = clamp(((h0 * u + rowX) / denom) * maxX, 0, maxX);
      const sy = clamp(((h3 * u + rowY) / denom) * maxY, 0, maxY);

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = sx - x0;
      const fy = sy - y0;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * srcW + x0) << 2;
      const i10 = (y0 * srcW + x1) << 2;
      const i01 = (y1 * srcW + x0) << 2;
      const i11 = (y1 * srcW + x1) << 2;

      warped[dstIdx] =
        srcRgba[i00] * w00 +
        srcRgba[i10] * w10 +
        srcRgba[i01] * w01 +
        srcRgba[i11] * w11;
      warped[dstIdx + 1] =
        srcRgba[i00 + 1] * w00 +
        srcRgba[i10 + 1] * w10 +
        srcRgba[i01 + 1] * w01 +
        srcRgba[i11 + 1] * w11;
      warped[dstIdx + 2] =
        srcRgba[i00 + 2] * w00 +
        srcRgba[i10 + 2] * w10 +
        srcRgba[i01 + 2] * w01 +
        srcRgba[i11 + 2] * w11;
      warped[dstIdx + 3] = 255;
      dstIdx += 4;
    }
  }

  const filter = settings.filter;
  const sharpenAmt = clamp(settings.sharpen / 100, 0, 1);
  const contrastScaled = clamp(settings.contrast * 1.8, -120, 120);
  const cFactor = (259 * (contrastScaled + 255)) / (255 * (259 - contrastScaled));
  const bOffset = (settings.brightness * 1.6) / 255;

  if (filter === 'original' && settings.contrast === 0 && settings.brightness === 0 && sharpenAmt === 0) {
    return { rgba: warped, width: outW, height: outH };
  }

  const { bg, bw, bh } =
    filter === 'original'
      ? { bg: new Float32Array(0), bw: 0, bh: 0 }
      : buildIlluminationMapCpu(warped, outW, outH);

  const out = new Uint8ClampedArray(outW * outH * 4);
  const sharpGain = sharpenAmt * 1.15;

  for (let py = 0; py < outH; py++) {
    const v = py * invOutH;
    const pyN = py > 0 ? py - 1 : 0;
    const pyS = py < outH - 1 ? py + 1 : outH - 1;
    for (let px = 0; px < outW; px++) {
      const u = px * invOutW;
      const idx = (py * outW + px) << 2;

      let r = warped[idx] / 255;
      let g = warped[idx + 1] / 255;
      let b = warped[idx + 2] / 255;

      // 5-tap unsharp mask
      if (sharpGain > 0.001) {
        const pxW = px > 0 ? px - 1 : 0;
        const pxE = px < outW - 1 ? px + 1 : outW - 1;
        const iN = (pyN * outW + px) << 2;
        const iS = (pyS * outW + px) << 2;
        const iW = (py * outW + pxW) << 2;
        const iE = (py * outW + pxE) << 2;
        const avgR = (warped[iN] + warped[iS] + warped[iW] + warped[iE]) * (0.25 / 255);
        const avgG = (warped[iN + 1] + warped[iS + 1] + warped[iW + 1] + warped[iE + 1]) * (0.25 / 255);
        const avgB = (warped[iN + 2] + warped[iS + 2] + warped[iW + 2] + warped[iE + 2]) * (0.25 / 255);
        r = clamp(r + sharpGain * (r - avgR), 0, 1);
        g = clamp(g + sharpGain * (g - avgG), 0, 1);
        b = clamp(b + sharpGain * (b - avgB), 0, 1);
      }

      if (filter !== 'original') {
        const bgLum = Math.max(0.14, sampleIllumBilinear(bg, bw, bh, u, v));
        const gain = Math.min(3.2, 0.985 / bgLum);

        if (filter === 'lighten') {
          const softGain = 1 + (gain - 1) * 0.78;
          r = clamp(r * softGain, 0, 1);
          g = clamp(g * softGain, 0, 1);
          b = clamp(b * softGain, 0, 1);
          r = clamp((r - 0.5) * 1.12 + 0.535, 0, 1);
          g = clamp((g - 0.5) * 1.12 + 0.535, 0, 1);
          b = clamp((b - 0.5) * 1.12 + 0.535, 0, 1);
        } else if (filter === 'magic-color') {
          r = clamp(r * gain, 0, 1);
          g = clamp(g * gain, 0, 1);
          b = clamp(b * gain, 0, 1);
          // Crisp white-point stretch + subtle saturation boost preserving colored ink
          const lumN = 0.299 * r + 0.587 * g + 0.114 * b;
          const chroma = Math.max(r, g, b) - Math.min(r, g, b);
          const paperPush = smoothstep(0.76, 0.93, lumN) * (1 - smoothstep(0.08, 0.22, chroma));
          r = r + (1 - r) * paperPush * 0.85;
          g = g + (1 - g) * paperPush * 0.85;
          b = b + (1 - b) * paperPush * 0.85;

          r = clamp((r - 0.48) * 1.24 + 0.51, 0, 1);
          g = clamp((g - 0.48) * 1.24 + 0.51, 0, 1);
          b = clamp((b - 0.48) * 1.24 + 0.51, 0, 1);
          const l2 = 0.299 * r + 0.587 * g + 0.114 * b;
          r = clamp(l2 + (r - l2) * 1.22, 0, 1);
          g = clamp(l2 + (g - l2) * 1.22, 0, 1);
          b = clamp(l2 + (b - l2) * 1.22, 0, 1);
        } else if (filter === 'grayscale') {
          const lum = clamp((0.299 * r + 0.587 * g + 0.114 * b) * gain, 0, 1);
          const v2 = clamp((lum - 0.5) * 1.38 + 0.57, 0, 1);
          r = g = b = v2;
        } else if (filter === 'bw') {
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const rel = lum / bgLum;
          const thresh = clamp(0.84 - settings.brightness * 0.002 + settings.contrast * 0.001, 0.62, 0.96);
          const whiteGuard = clamp(0.88 - settings.brightness * 0.0014, 0.72, 0.97);
          let val = 1;
          if (lum < whiteGuard) {
            val = smoothstep(thresh - 0.045, thresh + 0.045, rel);
          }
          r = g = b = val;
        } else if (filter === 'ink-saver') {
          const lum = clamp((0.299 * r + 0.587 * g + 0.114 * b) * gain, 0, 1);
          const normR = clamp(r * gain, 0, 1);
          const normG = clamp(g * gain, 0, 1);
          const normB = clamp(b * gain, 0, 1);
          // Desaturate lightly and bleach paper background aggressively for low-ink printing
          const push = smoothstep(0.62, 0.88, lum);
          const lift = (c: number): number => clamp((c - 0.44) * 1.48 + 0.56, 0, 1);
          r = lift(normR * 0.65 + lum * 0.35);
          g = lift(normG * 0.65 + lum * 0.35);
          b = lift(normB * 0.65 + lum * 0.35);
          r = r + (1 - r) * push;
          g = g + (1 - g) * push;
          b = b + (1 - b) * push;
        }
      }

      if (filter !== 'bw' && (settings.contrast !== 0 || settings.brightness !== 0)) {
        r = clamp(cFactor * (r - 0.5) + 0.5 + bOffset, 0, 1);
        g = clamp(cFactor * (g - 0.5) + 0.5 + bOffset, 0, 1);
        b = clamp(cFactor * (b - 0.5) + 0.5 + bOffset, 0, 1);
      }

      out[idx] = clampByte(Math.round(r * 255));
      out[idx + 1] = clampByte(Math.round(g * 255));
      out[idx + 2] = clampByte(Math.round(b * 255));
      out[idx + 3] = 255;
    }
  }

  return { rgba: out, width: outW, height: outH };
}
