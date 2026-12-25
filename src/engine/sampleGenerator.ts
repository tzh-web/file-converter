/**
 * Generates real procedural high-resolution test images locally in-browser so users can
 * immediately benchmark speed, compression ratios, and big-file memory budgeting.
 */
export async function generateSampleImage(preset: 'studio' | 'big-6k'): Promise<File> {
  const width = preset === 'big-6k' ? 5760 : 1920;
  const height = preset === 'big-6k' ? 3840 : 1280;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable.');

  // Rich architectural gradient backdrop with fine texture (tests real encoder compression!)
  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, '#f3efe6');
  bg.addColorStop(0.45, '#d6e2f5');
  bg.addColorStop(1, '#1e325c');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Geometric layered studio forms
  const circles = [
    { x: 0.25, y: 0.42, r: 0.28, color: 'rgba(27, 77, 255, 0.22)' },
    { x: 0.68, y: 0.34, r: 0.22, color: 'rgba(201, 74, 26, 0.28)' },
    { x: 0.52, y: 0.72, r: 0.31, color: 'rgba(13, 138, 85, 0.22)' },
  ];
  for (const c of circles) {
    ctx.beginPath();
    ctx.arc(width * c.x, height * c.y, Math.min(width, height) * c.r, 0, Math.PI * 2);
    ctx.fillStyle = c.color;
    ctx.fill();
  }

  // Fine calibration lines + micro-detail bars to test sharpness & chroma subsampling
  ctx.strokeStyle = 'rgba(20, 22, 26, 0.14)';
  ctx.lineWidth = Math.max(1, width / 1600);
  const step = Math.round(width / 32);
  for (let x = step; x < width; x += step) {
    ctx.beginPath();
    ctx.moveTo(x, height * 0.12);
    ctx.lineTo(x, height * 0.88);
    ctx.stroke();
  }

  // Color accuracy patches
  const swatches = ['#14161a', '#1b4dff', '#0d8a55', '#c94a1a', '#e8a317', '#ffffff'];
  const swW = Math.round(width * 0.08);
  const swH = Math.round(height * 0.08);
  const startX = Math.round(width * 0.08);
  const startY = Math.round(height * 0.78);
  swatches.forEach((hex, idx) => {
    ctx.fillStyle = hex;
    ctx.fillRect(startX + idx * (swW + Math.round(width * 0.012)), startY, swW, swH);
  });

  // Crisp studio label
  ctx.fillStyle = '#14161a';
  ctx.font = `700 ${Math.round(width * 0.036)}px system-ui, -apple-system, sans-serif`;
  ctx.fillText(
    preset === 'big-6k' ? 'PIXELFORGE 6K STRESS CHART' : 'PIXELFORGE STUDIO CHART',
    startX,
    Math.round(height * 0.22),
  );
  ctx.fillStyle = 'rgba(20, 22, 26, 0.68)';
  ctx.font = `500 ${Math.round(width * 0.018)}px monospace`;
  ctx.fillText(
    `${width} × ${height} px (${((width * height) / 1e6).toFixed(1)} MP) — Local Benchmark Asset`,
    startX,
    Math.round(height * 0.27),
  );

  // Add subtle film grain on a region for realistic photo entropy (makes PNG genuinely big!)
  if (preset === 'big-6k') {
    const imgData = ctx.getImageData(0, 0, width, height);
    const data = imgData.data;
    let seed = 1337;
    for (let i = 0; i < data.length; i += 4) {
      seed = (seed * 1664525 + 1013904223) | 0;
      const noise = ((seed >> 24) & 0x1f) - 16;
      data[i] = Math.max(0, Math.min(255, data[i] + noise));
      data[i + 1] = Math.max(0, Math.min(255, data[i + 1] + noise));
      data[i + 2] = Math.max(0, Math.min(255, data[i + 2] + noise));
    }
    ctx.putImageData(imgData, 0, 0);
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Sample export failed.'))), 'image/png');
  });

  canvas.width = 0;
  canvas.height = 0;

  const fileName =
    preset === 'big-6k' ? 'benchmark-6k-22mp.png' : 'studio-calibration-hd.png';
  return new File([blob], fileName, { type: 'image/png' });
}

function solveDeskToDocHomography(
  srcPts: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }],
  dstPts: [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }, { x: number; y: number }],
): Float64Array {
  const mat: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const u = srcPts[i].x;
    const v = srcPts[i].y;
    const x = dstPts[i].x;
    const y = dstPts[i].y;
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
    if (pivotRow !== col) {
      const tmp = mat[col];
      mat[col] = mat[pivotRow];
      mat[pivotRow] = tmp;
    }
    const pivot = mat[col][col];
    for (let j = col; j <= n; j++) mat[col][j] /= pivot;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = mat[row][col];
      for (let j = col; j <= n; j++) mat[row][j] -= factor * mat[col][j];
    }
  }
  const h = new Float64Array(9);
  for (let i = 0; i < 8; i++) h[i] = mat[i][8];
  h[8] = 1;
  return h;
}

function renderFlatDocumentSheet(pageVariant: 1 | 2, docW: number, docH: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = docW;
  c.height = docH;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D unavailable.');

  // Warm cream physical paper base
  ctx.fillStyle = '#f4f0e7';
  ctx.fillRect(0, 0, docW, docH);

  // Subtle top accent bar
  ctx.fillStyle = pageVariant === 1 ? '#1e7cff' : '#0da68a';
  ctx.fillRect(0, 0, docW, 18);

  // Header badge & brand
  ctx.fillStyle = pageVariant === 1 ? '#1e7cff' : '#0da68a';
  ctx.beginPath();
  ctx.roundRect(64, 62, 68, 68, 16);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 34px system-ui, -apple-system, sans-serif';
  ctx.fillText(pageVariant === 1 ? 'PF' : 'P2', 77, 108);

  ctx.fillStyle = '#121821';
  ctx.font = '700 42px system-ui, -apple-system, sans-serif';
  ctx.fillText(
    pageVariant === 1 ? 'PIXELFORGE INVOICE' : 'PROJECT SPECIFICATION',
    154,
    98,
  );
  ctx.fillStyle = '#4e5968';
  ctx.font = '500 21px monospace';
  ctx.fillText(
    pageVariant === 1
      ? 'DOC #INV-2026-0842  •  ISSUED DEC 25, 2026'
      : 'REF #SPEC-2026-04B  •  PAGE 2 OF 2',
    154,
    130,
  );

  // Horizontal divider
  ctx.strokeStyle = '#cbd2dc';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(64, 174);
  ctx.lineTo(docW - 64, 174);
  ctx.stroke();

  if (pageVariant === 1) {
    // Metadata columns
    ctx.fillStyle = '#6c7788';
    ctx.font = '700 17px system-ui, -apple-system, sans-serif';
    ctx.fillText('BILLED TO', 64, 224);
    ctx.fillText('PROJECT DETAILS', 500, 224);

    ctx.fillStyle = '#121821';
    ctx.font = '600 24px system-ui, -apple-system, sans-serif';
    ctx.fillText('Coastal Daylight Studio', 64, 260);
    ctx.fillText('Local WASM Pipeline Audit', 500, 260);
    ctx.fillStyle = '#4e5968';
    ctx.font = '400 20px system-ui, -apple-system, sans-serif';
    ctx.fillText('420 Harbor Avenue, Suite 12', 64, 292);
    ctx.fillText('billing@coastalstudio.example', 64, 322);
    ctx.fillText('Client-side WebGL2 & Worker Pool', 500, 292);
    ctx.fillText('Zero server uploads • Offline PWA', 500, 322);

    // Line-item table
    const tableY = 390;
    ctx.fillStyle = '#18202c';
    ctx.fillRect(64, tableY, docW - 128, 48);
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 19px system-ui, -apple-system, sans-serif';
    ctx.fillText('DESCRIPTION', 84, tableY + 31);
    ctx.fillText('QTY', 580, tableY + 31);
    ctx.fillText('AMOUNT', 725, tableY + 31);

    const rows = [
      ['Multi-cue Canny & Chroma Edge Detector', '1', '$1,200.00'],
      ['Zhang & He Vanishing-Point Rectification', '1', '$850.00'],
      ['WebGL2 4-Pass Shadow Removal Shaders', '1', '$1,450.00'],
      ['OPFS Multi-Page Session Persistence', '1', '$900.00'],
    ];
    rows.forEach(([desc, qty, amt], idx) => {
      const ry = tableY + 48 + idx * 66;
      if (idx % 2 === 1) {
        ctx.fillStyle = 'rgba(18, 24, 33, 0.045)';
        ctx.fillRect(64, ry, docW - 128, 66);
      }
      ctx.strokeStyle = '#d8dde4';
      ctx.beginPath();
      ctx.moveTo(64, ry + 66);
      ctx.lineTo(docW - 64, ry + 66);
      ctx.stroke();

      ctx.fillStyle = '#121821';
      ctx.font = '500 20px system-ui, -apple-system, sans-serif';
      ctx.fillText(desc, 84, ry + 40);
      ctx.font = '500 20px monospace';
      ctx.fillText(qty, 592, ry + 40);
      ctx.fillText(amt, 710, ry + 40);
    });

    // Total box
    ctx.fillStyle = '#e7f1ff';
    ctx.beginPath();
    ctx.roundRect(510, 735, docW - 574, 84, 12);
    ctx.fill();
    ctx.strokeStyle = '#1e7cff';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = '#1254b8';
    ctx.font = '700 20px system-ui, -apple-system, sans-serif';
    ctx.fillText('TOTAL DUE', 536, 785);
    ctx.font = '700 30px monospace';
    ctx.fillText('$4,400.00', 672, 788);

    // Mint PAID stamp
    ctx.save();
    ctx.translate(220, 825);
    ctx.rotate(-0.18);
    ctx.strokeStyle = '#0da68a';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.roundRect(-118, -42, 236, 84, 12);
    ctx.stroke();
    ctx.fillStyle = '#0da68a';
    ctx.font = '800 40px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('VERIFIED', 0, 14);
    ctx.restore();
  } else {
    // Page 2: Technical notes & checklist diagram
    ctx.fillStyle = '#121821';
    ctx.font = '700 28px system-ui, -apple-system, sans-serif';
    ctx.fillText('Optical Pipeline Checklist', 64, 236);

    const paragraphs = [
      '1. Input frames are downscaled to 320 px max side and transferred zero-copy',
      '   to the dedicated Scanner Web Worker for 5x5 Gaussian smoothing and',
      '   luminance + chroma Canny non-maximum suppression.',
      '',
      '2. Candidate convex quadrilaterals are scored from foreground paper',
      '   segmentation, dominant line intersections, and closed contour hulls.',
      '',
      '3. Zhang & He single-view geometry recovers the true aspect ratio of',
      '   angled shots without distorting typography or circular seals.',
    ];
    ctx.fillStyle = '#252f3d';
    ctx.font = '400 22px system-ui, -apple-system, sans-serif';
    paragraphs.forEach((line, idx) => {
      ctx.fillText(line, 64, 286 + idx * 36);
    });

    // Coral highlight callout
    ctx.fillStyle = '#fff0ec';
    ctx.beginPath();
    ctx.roundRect(64, 650, docW - 128, 120, 14);
    ctx.fill();
    ctx.strokeStyle = '#f05a3c';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = '#b5341b';
    ctx.font = '700 22px system-ui, -apple-system, sans-serif';
    ctx.fillText('SHADOW REMOVAL TEST BAND', 92, 696);
    ctx.fillStyle = '#4e5968';
    ctx.font = '400 20px system-ui, -apple-system, sans-serif';
    ctx.fillText('Compare Original vs. Magic Color or Ink Saver to verify uniform white paper.', 92, 736);
  }

  // Signature block near bottom
  ctx.strokeStyle = '#1e7cff';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(96, docH - 180);
  ctx.bezierCurveTo(130, docH - 250, 175, docH - 140, 215, docH - 205);
  ctx.bezierCurveTo(245, docH - 245, 260, docH - 155, 315, docH - 188);
  ctx.bezierCurveTo(340, docH - 202, 360, docH - 178, 410, docH - 190);
  ctx.stroke();

  ctx.strokeStyle = '#8b95a5';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(64, docH - 148);
  ctx.lineTo(440, docH - 148);
  ctx.stroke();
  ctx.fillStyle = '#6c7788';
  ctx.font = '500 18px system-ui, -apple-system, sans-serif';
  ctx.fillText('Authorized Signature', 64, docH - 118);

  // Footer
  ctx.fillStyle = '#6c7788';
  ctx.font = '500 16px monospace';
  ctx.fillText('PIXELFORGE LOCAL CAMSCANNER TEST SHEET  •  NO UPLOADS', 64, docH - 52);

  return c;
}

/**
 * Generates a realistic perspective-skewed, shadow-cast photo of an A4 document
 * resting on a dark desk so users can immediately test auto-edge detection,
 * Zhang & He aspect-ratio rectification, and CamScanner shadow removal locally.
 */
export async function generateDocumentScanSample(pageVariant: 1 | 2 = 1): Promise<File> {
  const width = 1200;
  const height = 1560;
  const docW = 900;
  const docH = 1272;

  const docCanvas = renderFlatDocumentSheet(pageVariant, docW, docH);
  const docCtx = docCanvas.getContext('2d', { willReadFrequently: true });
  if (!docCtx) throw new Error('Canvas 2D unavailable.');
  const docPixels = docCtx.getImageData(0, 0, docW, docH).data;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D unavailable.');

  // Dark walnut/charcoal desk backdrop with subtle directional lighting
  const bg = ctx.createRadialGradient(
    width * 0.3,
    height * 0.25,
    width * 0.1,
    width * 0.55,
    height * 0.55,
    width * 0.95,
  );
  bg.addColorStop(0, pageVariant === 1 ? '#363b42' : '#2e383b');
  bg.addColorStop(1, '#181c22');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Subtle horizontal desk grain bands
  ctx.fillStyle = 'rgba(255, 255, 255, 0.025)';
  for (let y = 0; y < height; y += 14) {
    ctx.fillRect(0, y, width, (y % 42 === 0 ? 3 : 1));
  }

  // Skewed A4 paper quad in normalized desk coords
  const normQuad: [
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
  ] =
    pageVariant === 1
      ? [
          { x: 0.15, y: 0.1 },
          { x: 0.86, y: 0.14 },
          { x: 0.9, y: 0.89 },
          { x: 0.11, y: 0.86 },
        ]
      : [
          { x: 0.13, y: 0.12 },
          { x: 0.88, y: 0.09 },
          { x: 0.86, y: 0.88 },
          { x: 0.15, y: 0.9 },
        ];

  const pxQuad: [
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
    { x: number; y: number },
  ] = [
    { x: normQuad[0].x * width, y: normQuad[0].y * height },
    { x: normQuad[1].x * width, y: normQuad[1].y * height },
    { x: normQuad[2].x * width, y: normQuad[2].y * height },
    { x: normQuad[3].x * width, y: normQuad[3].y * height },
  ];

  // Drop shadow cast beneath the physical sheet
  ctx.save();
  ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
  ctx.shadowBlur = 28;
  ctx.shadowOffsetX = 12;
  ctx.shadowOffsetY = 16;
  ctx.beginPath();
  ctx.moveTo(pxQuad[0].x, pxQuad[0].y);
  ctx.lineTo(pxQuad[1].x, pxQuad[1].y);
  ctx.lineTo(pxQuad[2].x, pxQuad[2].y);
  ctx.lineTo(pxQuad[3].x, pxQuad[3].y);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Inverse homography from desk pixel -> flat document pixel
  const invH = solveDeskToDocHomography(pxQuad, [
    { x: 0, y: 0 },
    { x: docW - 1, y: 0 },
    { x: docW - 1, y: docH - 1 },
    { x: 0, y: docH - 1 },
  ]);

  const imgData = ctx.getImageData(0, 0, width, height);
  const out = imgData.data;

  const h0 = invH[0];
  const h1 = invH[1];
  const h2 = invH[2];
  const h3 = invH[3];
  const h4 = invH[4];
  const h5 = invH[5];
  const h6 = invH[6];
  const h7 = invH[7];

  for (let y = 0; y < height; y++) {
    const ryX = h1 * y + h2;
    const ryY = h4 * y + h5;
    const ryW = h7 * y + 1;
    for (let x = 0; x < width; x++) {
      const denom = h6 * x + ryW;
      const sx = (h0 * x + ryX) / denom;
      const sy = (h3 * x + ryY) / denom;
      if (sx < 0 || sx > docW - 1 || sy < 0 || sy > docH - 1) continue;

      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = x0 < docW - 1 ? x0 + 1 : docW - 1;
      const y1 = y0 < docH - 1 ? y0 + 1 : docH - 1;
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * docW + x0) << 2;
      const i10 = (y0 * docW + x1) << 2;
      const i01 = (y1 * docW + x0) << 2;
      const i11 = (y1 * docW + x1) << 2;

      // Diagonal ambient hand/phone shadow across lower-right half
      const diagT = Math.max(0, Math.min(1, ((x / width) * 0.62 + (y / height) * 0.58 - 0.58) / 0.48));
      const shadowMul = 1 - diagT * diagT * (3 - 2 * diagT) * 0.36;

      const di = (y * width + x) << 2;
      out[di] =
        (docPixels[i00] * w00 + docPixels[i10] * w10 + docPixels[i01] * w01 + docPixels[i11] * w11) *
        shadowMul;
      out[di + 1] =
        (docPixels[i00 + 1] * w00 +
          docPixels[i10 + 1] * w10 +
          docPixels[i01 + 1] * w01 +
          docPixels[i11 + 1] * w11) *
        (shadowMul * 0.99);
      out[di + 2] =
        (docPixels[i00 + 2] * w00 +
          docPixels[i10 + 2] * w10 +
          docPixels[i01 + 2] * w01 +
          docPixels[i11 + 2] * w11) *
        (shadowMul * 1.02);
      out[di + 3] = 255;
    }
  }
  ctx.putImageData(imgData, 0, 0);

  docCanvas.width = 0;
  docCanvas.height = 0;

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Document sample export failed.'))),
      'image/jpeg',
      0.92,
    );
  });

  canvas.width = 0;
  canvas.height = 0;

  return new File([blob], `sample-document-p${pageVariant}.jpg`, { type: 'image/jpeg' });
}
