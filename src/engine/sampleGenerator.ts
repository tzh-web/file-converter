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
