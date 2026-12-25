# PixelForge

**Fast, 100% browser-side image converter engineered for large files, batch processing, and offline use.**

PixelForge converts, resizes, strips metadata from, and packages images directly inside your browser using lazy-loaded WebAssembly codecs and parallel Web Workers. No files ever leave your device, no backend server is required, and no special cross-origin HTTP headers are needed.

![PixelForge Architecture & Feature Overview](docs/pixelforge-architecture.png)

## Why It Runs Independently

- **Zero backend, zero uploads:** All decoding, color compositing, resizing, encoding, EXIF stripping, and ZIP packaging execute locally in the browser.
- **No COOP/COEP headers required:** Every WASM codec (`libavif`, `libjxl`, `libwebp`, `MozJPEG`, `OxiPNG`, `libheif`) is explicitly imported as a single-threaded WASM module via Vite `?url`. Because it never relies on `SharedArrayBuffer`, PixelForge deploys cleanly to GitHub Pages, Cloudflare Pages, Netlify, or any static file server without custom HTTP response headers.
- **Offline-capable PWA:** Configured with `vite-plugin-pwa` (Workbox) to precache the app shell and cache `.wasm` codecs (`CacheFirst`, 90-day retention) so conversions continue working completely offline after first load.
- **Relative asset paths (`base: './'`):** Works under any subpath (such as `https://tzh-web.github.io/file-converter/`) or root domain with zero build reconfiguration.
- **Dark Mode & Liquid Glass Display:** Supports instant Auto (System), Dark, and Light color themes paired with a toggleable translucent Liquid Glass display mode, persisted locally in `localStorage` with zero theme flash on load.

## Supported Format Matrix

| Format | Extensions | Input | Output | Engine / Codec | Quality | Lossless | Alpha |
| :--- | :--- | :---: | :---: | :--- | :---: | :---: | :---: |
| **WebP** | `.webp` | Yes | Yes | `libwebp` WASM | Yes | Yes | Yes |
| **AVIF** | `.avif` | Yes | Yes | `libavif` WASM | Yes | Yes | Yes |
| **JPEG** | `.jpg`, `.jpeg`, `.jfif` | Yes | Yes | `MozJPEG` WASM / Native | Yes | No | No (matte fill) |
| **PNG** | `.png` | Yes | Yes | Native + `OxiPNG` WASM | No | Yes | Yes |
| **JPEG XL** | `.jxl` | Yes | Yes | `libjxl` WASM / Native | Yes | Yes | Yes |
| **HEIC / HEIF** | `.heic`, `.heif`, `.hif` | Yes | No | `libheif-js` WASM | — | — | — |
| **TIFF** | `.tif`, `.tiff` | Yes | Yes | `utif2` (uncompressed raster) | No | Yes | Yes |
| **GIF** | `.gif` | Yes | Yes | `gifenc` (256-color palette) | No | No | Yes (1-bit) |
| **BMP** | `.bmp`, `.dib` | Yes | Yes | Pure TS 24-bit BMP | No | Yes | No (matte fill) |
| **ICO** | `.ico` | Yes | Yes | Pure TS multi-size PNG-in-ICO (16–256px) | No | Yes | Yes |
| **SVG** | `.svg` | Yes | Yes | Vector rasterizer (in) / Embedded ViewBox wrapper (out) | No | Yes | Yes |
| **PDF** | `.pdf` | Yes | Yes | `pdfjs-dist` multi-page rasterizer (in) / Pure TS PDF 1.4 encoder & batch merger (out) | Yes | Yes | No (matte fill) |

Additional processing controls include direct mobile **Choose Photos** (`accept="image/*"`) and **Take Photo** (`capture="environment"`) intake, one-tap **Quick Phone Presets** (`Phone Share JPG`, `Compact WebP`, `High-Res JPG`, `Scan → A4 PDF`), native **Share / Save** via Web Share API Level 2 (single and batch up to 10 files), flexible resizing (`original`, `fit`, `exact`, `percent` with `contain`, `cover`, or `stretch`), customizable matte background compositing for non-alpha targets, PDF page size presets (`Fit to Image`, `A4`, `A5`, `US Letter`), configurable PDF input render DPI (`150` / `200` / `300 DPI`), queue reordering (**Drag & Drop**, **Move Up/Down**, **Natural Sort 1→9**, **Reverse**) with per-page `90°` rotation, and header-slice EXIF/metadata inspection & stripping (with optional JPEG EXIF preservation).

## Document Scanner (CamScanner Studio)

Dedicated `#scanner` workspace engineered for fast, crisp physical-document scanning—100% locally in your browser with zero new dependencies:

- **Hybrid WebGL2 + CV Worker Engine:** A dedicated Web Worker runs 5×5 Gaussian smoothing, luminance + chroma Canny non-maximum suppression, foreground paper segmentation, dominant line intersections, and closed-contour scoring (`src/engine/scanner.worker.ts`), while a 4-pass WebGL2 shader pipeline (`src/engine/scannerGpu.ts`) delivers instant perspective warping, morphological-Gaussian shadow removal, and unsharp-mask text sharpening (with automatic CPU worker fallback).
- **Live Camera Viewfinder & Auto-Shutter:** Real-time border tracking with smoothed polygon overlay, toggleable **Single** / **Batch** capture modes, and a `0.8s` lock-ring **Auto-Shutter**—plus a clean device-file fallback when no camera is available.
- **Precision Cropping & Vanishing-Point Rectification:** 4 corner handles + 4 edge midpoint pill handles with parallel edge shifting, **magnetic edge snap**, an **auto-dodging 2.5× magnifying loupe**, keyboard arrow nudging, `Rotate 90°`, and **Zhang & He** true aspect-ratio estimation paired with **Auto (3D)**, **A4**, **US Letter**, and **ID Card** chips.
- **CamScanner 6-Filter Strip:** Switch live between **Original**, **Lighten / Docs**, **Magic Color** (default), **Grayscale**, **Crisp B&W**, and **Ink Saver** with **Contrast**, **Brightness**, **Text Sharpen** sliders, **Hold to Compare Original**, and **Apply Filter & Tone to All Pages**.
- **OPFS Multi-Page Session & Direct Export:** Active multi-page decks persist automatically in OPFS (`pixelforge-scanner-session`) across tab switches and page reloads. Export directly to **Multi-Page PDF** (`A4` / `US Letter` / `Fit`, `Compact` / `Print` / `Max`), **Images ZIP**, **Native Share**, **Send Pages to Queue**, or **Open in Book Studio**—and click **Scan** on any Converter queue item to edit it in isolated single-item focus mode without disturbing your saved scan session.

## Book & Merge Studio

Compile ordered photos, scans, or PDF pages (including unconverted `.heic`, `.tiff`, `.jxl`, `.svg`, and `.pdf` inputs) into a single book or stitched image—100% locally with zero backend servers:

- **PDF Book (`.pdf`):** Supports `A4`, `A5`, `US Letter`, or `Fit to Image`, **Single Page** or **2-Up Spread**, **LTR** or **RTL** reading direction, First-Photo Cover or Unicode-safe generated **Title Page**, margin presets (`None`, `Tight`, `Classic`, `Wide`), paper tints (`White`, `Warm Cream`, `Obsidian`), centered vector page numbers, lossless FlateDecode option, and PDF `/Info` + `/ViewerPreferences` metadata.
- **EPUB 3.0 E-Book (`.epub`):** Standards-compliant fixed-layout EPUB 3.0 archive (uncompressed first-entry `mimetype`, `META-INF/container.xml`, `OEBPS/content.opf`, `nav.xhtml`, `toc.ncx`, per-page XHTML) ready for Apple Books, Kindle, Google Play Books, and Kobo.
- **CBZ Comic / Manga Archive (`.cbz`):** Zero-recompression ordered image archive (`JPEG`, `WebP`, or `PNG`) with embedded `ComicInfo.xml` metadata (Title, Writer, PageCount, RTL Manga flag, FrontCover tag).
- **Stitched Long Image (`.webp` / `.jpg` / `.png`):** Combines images into a continuous **Vertical Strip**, **Horizontal Strip**, **2-Column Grid**, or **3-Column Grid** with dimension matching, configurable gap and canvas background, and automatic browser canvas safety clamping (`16,384 px` / `~80 MP`).
- **Interactive Book Reader Preview:** Flip through Cover/Title Page, Single or 2-Up Spreads, paper tint, margins, rotation, LTR/RTL order, and page numbers via buttons, keyboard arrows, touch swipe, or the page scrubber—and reorder or rotate pages live in sync with the main queue before downloading or sharing.

## Big-File Architecture

PixelForge is built to handle high-megapixel images and large multi-file batches without freezing the UI or crashing the browser tab:

1. **Single-Threaded WASM Worker Pool (`src/engine/workerPool.ts`, `src/engine/convert.worker.ts`)**
   Runs lazy-loaded, single-threaded WASM codecs across up to `N` independent ES module Web Workers (configurable `1–8`). This achieves true multi-core parallelism across batch queues without `SharedArrayBuffer` or COOP/COEP headers.
2. **Adaptive Pixel Memory Budgeting (`src/engine/workerPool.ts`)**
   Before dispatching a job, PixelForge inspects only the leading header bytes (`64 KB` for magic-byte format detection & fast dimensions; `128 KB` for EXIF inspection) and estimates working pixel memory (`~3×` uncompressed RGBA plus source file size). Concurrency automatically throttles to stay within the configured memory budget (`256–4096 MB`), while always allowing at least one active job so oversized 50 MP+ images still complete cleanly.
3. **Zero-Copy Transferable ArrayBuffers**
   Input and output `ArrayBuffer` payloads are moved across worker boundaries as `Transferable` objects instead of cloned, avoiding duplicate memory spikes on large buffers.
4. **OPFS Output Staging (`src/engine/storage.ts`)**
   Converted files are written to the browser's Origin Private File System (`pixelforge-staging`) rather than held in the JavaScript heap, keeping RAM usage flat across large batches. If OPFS is unavailable or read-only (such as in some private browsing sessions), staging seamlessly falls back to in-memory `Blob`s.
5. **Streaming ZIP Export with Zero-Recompression Store (`src/engine/zipExporter.ts`)**
   Batch downloads stream completed outputs one-by-one from OPFS in `2 MB` non-blocking slices via `fflate`. Already-compressed formats (`jpg`, `jpeg`, `png`, `webp`, `avif`, `jxl`, `gif`, `ico`) use `ZipPassThrough` (store-only, zero CPU recompression), while uncompressed formats (`bmp`, `tiff`, `svg`) use `ZipDeflate`, with automatic filename deduplication.

## Local Development

**Prerequisites:** Node.js `22+` and `npm`.

```bash
# Install dependencies
npm install

# Start the local Vite dev server
npm run dev

# Type-check and build the production PWA bundle to dist/
npm run build

# Preview the production build locally
npm run preview
```

## Deploying to GitHub Pages

This repository includes a ready-to-use GitHub Actions workflow at [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) configured for `tzh-web/file-converter`.

1. Push the repository to GitHub (`main` branch).
2. In your GitHub repository, open **Settings → Pages**.
3. Under **Build and deployment → Source**, select **GitHub Actions**.
4. Push to `main` (or open **Actions → Deploy to GitHub Pages → Run workflow**) to build and publish `dist/` automatically.

No custom headers or `base` path overrides are required.

### Cloudflare Web Analytics

Production builds include the privacy-friendly [Cloudflare Web Analytics](https://www.cloudflare.com/web-analytics/) beacon (anonymous page views and visits only—no cookies, personal data, or file uploads). It is skipped during `npm run dev` and can be overridden with the `VITE_CF_WEB_ANALYTICS_TOKEN` environment/GitHub Actions variable.
