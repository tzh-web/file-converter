/**
 * Lazy-loaded single-threaded WebAssembly & pure-JS image codecs.
 *
 * By explicitly importing single-threaded WASM builds and resolving their URLs via Vite `?url`,
 * this engine NEVER requires SharedArrayBuffer or COOP/COEP HTTP headers — so every codec
 * works identically on GitHub Pages, Cloudflare Pages, Netlify, localhost, and offline PWAs.
 */

type AvifEncModule = Awaited<ReturnType<typeof import('@jsquash/avif/codec/enc/avif_enc.js').default>>;
type AvifDecModule = Awaited<ReturnType<typeof import('@jsquash/avif/codec/dec/avif_dec.js').default>>;
type JxlEncModule = Awaited<ReturnType<typeof import('@jsquash/jxl/codec/enc/jxl_enc.js').default>>;
type JxlDecModule = Awaited<ReturnType<typeof import('@jsquash/jxl/codec/dec/jxl_dec.js').default>>;
type WebpEncModule = Awaited<ReturnType<typeof import('@jsquash/webp/codec/enc/webp_enc.js').default>>;
type WebpDecModule = Awaited<ReturnType<typeof import('@jsquash/webp/codec/dec/webp_dec.js').default>>;
type MozJpegEncModule = Awaited<ReturnType<typeof import('@jsquash/jpeg/codec/enc/mozjpeg_enc.js').default>>;
type MozJpegDecModule = Awaited<ReturnType<typeof import('@jsquash/jpeg/codec/dec/mozjpeg_dec.js').default>>;
type OxipngModule = typeof import('@jsquash/oxipng/codec/pkg/squoosh_oxipng.js');
type LibHeifModule = Awaited<ReturnType<typeof import('libheif-js/libheif-wasm/libheif-bundle.mjs').default>>;

let avifEncPromise: Promise<AvifEncModule> | null = null;
let avifDecPromise: Promise<AvifDecModule> | null = null;
let jxlEncPromise: Promise<JxlEncModule> | null = null;
let jxlDecPromise: Promise<JxlDecModule> | null = null;
let webpEncPromise: Promise<WebpEncModule> | null = null;
let webpDecPromise: Promise<WebpDecModule> | null = null;
let mozJpegEncPromise: Promise<MozJpegEncModule> | null = null;
let mozJpegDecPromise: Promise<MozJpegDecModule> | null = null;
let oxipngPromise: Promise<OxipngModule> | null = null;
let libheifPromise: Promise<LibHeifModule> | null = null;

async function loadAvifEncoder(): Promise<AvifEncModule> {
  if (!avifEncPromise) {
    avifEncPromise = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/avif/codec/enc/avif_enc.js'),
        import('@jsquash/avif/codec/enc/avif_enc.wasm?url'),
      ]);
      return factory({ noInitialRun: true, locateFile: () => wasmUrl });
    })();
  }
  return avifEncPromise;
}

async function loadAvifDecoder(): Promise<AvifDecModule> {
  if (!avifDecPromise) {
    avifDecPromise = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/avif/codec/dec/avif_dec.js'),
        import('@jsquash/avif/codec/dec/avif_dec.wasm?url'),
      ]);
      return factory({ noInitialRun: true, locateFile: () => wasmUrl });
    })();
  }
  return avifDecPromise;
}

async function loadJxlEncoder(): Promise<JxlEncModule> {
  if (!jxlEncPromise) {
    jxlEncPromise = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/jxl/codec/enc/jxl_enc.js'),
        import('@jsquash/jxl/codec/enc/jxl_enc.wasm?url'),
      ]);
      return factory({ noInitialRun: true, locateFile: () => wasmUrl });
    })();
  }
  return jxlEncPromise;
}

async function loadJxlDecoder(): Promise<JxlDecModule> {
  if (!jxlDecPromise) {
    jxlDecPromise = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/jxl/codec/dec/jxl_dec.js'),
        import('@jsquash/jxl/codec/dec/jxl_dec.wasm?url'),
      ]);
      return factory({ noInitialRun: true, locateFile: () => wasmUrl });
    })();
  }
  return jxlDecPromise;
}

async function loadWebpEncoder(): Promise<WebpEncModule> {
  if (!webpEncPromise) {
    webpEncPromise = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/webp/codec/enc/webp_enc.js'),
        import('@jsquash/webp/codec/enc/webp_enc.wasm?url'),
      ]);
      return factory({ noInitialRun: true, locateFile: () => wasmUrl });
    })();
  }
  return webpEncPromise;
}

async function loadWebpDecoder(): Promise<WebpDecModule> {
  if (!webpDecPromise) {
    webpDecPromise = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/webp/codec/dec/webp_dec.js'),
        import('@jsquash/webp/codec/dec/webp_dec.wasm?url'),
      ]);
      return factory({ noInitialRun: true, locateFile: () => wasmUrl });
    })();
  }
  return webpDecPromise;
}

async function loadMozJpegEncoder(): Promise<MozJpegEncModule> {
  if (!mozJpegEncPromise) {
    mozJpegEncPromise = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/jpeg/codec/enc/mozjpeg_enc.js'),
        import('@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm?url'),
      ]);
      return factory({ noInitialRun: true, locateFile: () => wasmUrl });
    })();
  }
  return mozJpegEncPromise;
}

async function loadMozJpegDecoder(): Promise<MozJpegDecModule> {
  if (!mozJpegDecPromise) {
    mozJpegDecPromise = (async () => {
      const [{ default: factory }, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/jpeg/codec/dec/mozjpeg_dec.js'),
        import('@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm?url'),
      ]);
      return factory({ noInitialRun: true, locateFile: () => wasmUrl });
    })();
  }
  return mozJpegDecPromise;
}

async function loadOxipng(): Promise<OxipngModule> {
  if (!oxipngPromise) {
    oxipngPromise = (async () => {
      const [mod, { default: wasmUrl }] = await Promise.all([
        import('@jsquash/oxipng/codec/pkg/squoosh_oxipng.js'),
        import('@jsquash/oxipng/codec/pkg/squoosh_oxipng_bg.wasm?url'),
      ]);
      await mod.default(wasmUrl);
      return mod;
    })();
  }
  return oxipngPromise;
}

async function loadLibHeif(): Promise<LibHeifModule> {
  if (!libheifPromise) {
    libheifPromise = (async () => {
      const { default: init } = await import('libheif-js/libheif-wasm/libheif-bundle.mjs');
      return init();
    })();
  }
  return libheifPromise;
}

export async function decodeAvifWasm(bytes: Uint8Array): Promise<ImageData> {
  const mod = await loadAvifDecoder();
  const decoded = mod.decode(bytes);
  if (!decoded) throw new Error('AVIF WASM decode failed.');
  return decoded;
}

export async function decodeJxlWasm(bytes: Uint8Array): Promise<ImageData> {
  const mod = await loadJxlDecoder();
  const decoded = mod.decode(bytes);
  if (!decoded) throw new Error('JPEG XL WASM decode failed.');
  return decoded;
}

export async function decodeWebpWasm(bytes: Uint8Array): Promise<ImageData> {
  const mod = await loadWebpDecoder();
  const decoded = mod.decode(bytes);
  if (!decoded) throw new Error('WebP WASM decode failed.');
  return decoded;
}

export async function decodeJpegWasm(bytes: Uint8Array): Promise<ImageData> {
  const mod = await loadMozJpegDecoder();
  const decoded = mod.decode(bytes);
  if (!decoded) throw new Error('MozJPEG WASM decode failed.');
  return decoded;
}

export async function decodeHeicWasm(bytes: Uint8Array): Promise<ImageData> {
  const libheif = await loadLibHeif();
  const decoder = new libheif.HeifDecoder();
  const handles = decoder.decode(bytes);
  if (!handles || handles.length === 0) {
    throw new Error('Could not decode HEIC/HEIF image.');
  }

  const primary = handles.find((h) => h.is_primary()) ?? handles[0];
  try {
    const width = primary.get_width();
    const height = primary.get_height();
    const rgba = new Uint8ClampedArray(width * height * 4);
    await new Promise<void>((resolve, reject) => {
      primary.display({ data: rgba, width, height }, (result) => {
        if (!result) {
          reject(new Error('HEIC pixel display decoding failed.'));
        } else {
          resolve();
        }
      });
    });
    return new ImageData(rgba, width, height);
  } finally {
    for (const h of handles) {
      h.free();
    }
  }
}

export async function decodeTiffJs(buffer: ArrayBuffer): Promise<ImageData> {
  const UTIF = await import('utif2');
  const ifds = UTIF.decode(buffer);
  if (!ifds || ifds.length === 0) {
    throw new Error('TIFF file contains no readable image directory.');
  }
  const first = ifds[0];
  UTIF.decodeImage(buffer, first);
  const rgba = UTIF.toRGBA8(first);
  return new ImageData(
    new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.byteLength),
    first.width,
    first.height,
  );
}

export async function encodeTiffJs(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<ArrayBuffer> {
  const UTIF = await import('utif2');
  return UTIF.encodeImage(rgba, width, height);
}

export async function encodeGifJs(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Promise<ArrayBuffer> {
  const { GIFEncoder, quantize, applyPalette } = await import('gifenc');
  let hasTransparency = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] < 128) {
      hasTransparency = true;
      break;
    }
  }

  const format = hasTransparency ? 'rgba4444' : 'rgb565';
  const palette = quantize(rgba, 256, {
    format,
    oneBitAlpha: hasTransparency,
  });
  const index = applyPalette(rgba, palette, format);

  let transparentIndex = -1;
  if (hasTransparency) {
    transparentIndex = palette.findIndex((c) => c.length >= 4 && c[3] === 0);
  }

  const gif = GIFEncoder();
  gif.writeFrame(index, width, height, {
    palette,
    transparent: transparentIndex >= 0,
    transparentIndex: transparentIndex >= 0 ? transparentIndex : undefined,
  });
  gif.finish();
  const out = gif.bytes();
  return out.slice().buffer;
}

export async function encodeAvifWasm(
  imageData: ImageData,
  quality: number,
  lossless: boolean,
  effort: number,
): Promise<ArrayBuffer> {
  const mod = await loadAvifEncoder();
  // Map UI effort (1=fast .. 9=max compression) to libavif speed (9=fast .. 2=slow)
  const speed = Math.max(2, Math.min(10, 11 - effort));
  const opts = {
    quality: lossless ? 100 : quality,
    qualityAlpha: -1,
    denoiseLevel: 0,
    tileColsLog2: imageData.width >= 2048 ? 1 : 0,
    tileRowsLog2: imageData.height >= 2048 ? 1 : 0,
    speed,
    subsample: lossless ? 3 : 1,
    chromaDeltaQ: false,
    sharpness: 0,
    tune: 0,
    enableSharpYUV: false,
    bitDepth: 8,
    lossless,
  };
  const encoded = mod.encode(
    new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength),
    imageData.width,
    imageData.height,
    opts,
  );
  if (!encoded) throw new Error('AVIF encoding failed.');
  return encoded.slice().buffer;
}

export async function encodeJxlWasm(
  imageData: ImageData,
  quality: number,
  lossless: boolean,
  effort: number,
): Promise<ArrayBuffer> {
  const mod = await loadJxlEncoder();
  const clampedEffort = Math.max(1, Math.min(9, effort));
  const opts = {
    effort: clampedEffort,
    quality: lossless ? 100 : quality,
    progressive: false,
    epf: -1,
    lossyPalette: false,
    decodingSpeedTier: 0,
    photonNoiseIso: 0,
    lossyModular: false,
    lossless,
  };
  const encoded = mod.encode(imageData.data, imageData.width, imageData.height, opts);
  if (!encoded) throw new Error('JPEG XL encoding failed.');
  return encoded.slice().buffer;
}

export async function encodeWebpWasm(
  imageData: ImageData,
  quality: number,
  lossless: boolean,
  effort: number,
  lowMemory: boolean,
): Promise<ArrayBuffer> {
  const mod = await loadWebpEncoder();
  const method = Math.max(0, Math.min(6, Math.round((effort / 9) * 6)));
  const opts = {
    quality: lossless ? 100 : quality,
    target_size: 0,
    target_PSNR: 0,
    method,
    sns_strength: 50,
    filter_strength: 60,
    filter_sharpness: 0,
    filter_type: 1,
    partitions: 0,
    segments: 4,
    pass: 1,
    show_compressed: 0,
    preprocessing: 0,
    autofilter: 0,
    partition_limit: 0,
    alpha_compression: 1,
    alpha_filtering: 1,
    alpha_quality: lossless ? 100 : Math.min(100, quality + 10),
    lossless: lossless ? 1 : 0,
    exact: 0,
    image_hint: 0,
    emulate_jpeg_size: 0,
    thread_level: 0,
    low_memory: lowMemory ? 1 : 0,
    near_lossless: 100,
    use_delta_palette: 0,
    use_sharp_yuv: 0,
  };
  const encoded = mod.encode(
    new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength),
    imageData.width,
    imageData.height,
    opts,
  );
  if (!encoded) throw new Error('WebP WASM encoding failed.');
  return encoded.slice().buffer;
}

export async function encodeMozJpegWasm(
  imageData: ImageData,
  quality: number,
): Promise<ArrayBuffer> {
  const mod = await loadMozJpegEncoder();
  const opts = {
    quality,
    baseline: false,
    arithmetic: false,
    progressive: true,
    optimize_coding: true,
    smoothing: 0,
    color_space: 3,
    quant_table: 3,
    trellis_multipass: false,
    trellis_opt_zero: false,
    trellis_opt_table: false,
    trellis_loops: 1,
    auto_subsample: true,
    chroma_subsample: 2,
    separate_chroma_quality: false,
    chroma_quality: quality,
  };
  const encoded = mod.encode(
    new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength),
    imageData.width,
    imageData.height,
    opts,
  );
  if (!encoded) throw new Error('MozJPEG encoding failed.');
  return encoded.slice().buffer;
}

export async function optimizePngWasm(
  pngBytes: Uint8Array,
  level: number,
): Promise<ArrayBuffer> {
  const mod = await loadOxipng();
  const safeLevel = Math.max(1, Math.min(4, level));
  const out = mod.optimise(pngBytes, safeLevel, false, true);
  return out.slice().buffer;
}
