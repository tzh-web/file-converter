declare module '*.wasm?url' {
  const url: string;
  export default url;
}

declare module '*.mjs?url' {
  const url: string;
  export default url;
}

declare module 'utif2' {
  export interface IFD {
    width: number;
    height: number;
    t256?: number[];
    t257?: number[];
    t274?: number[];
    [key: string]: unknown;
  }
  export function decode(buffer: ArrayBuffer): IFD[];
  export function decodeImage(buffer: ArrayBuffer, ifd: IFD): void;
  export function toRGBA8(ifd: IFD): Uint8Array;
  export function encodeImage(
    rgba: Uint8Array | Uint8ClampedArray,
    width: number,
    height: number,
  ): ArrayBuffer;
}

declare module 'gifenc' {
  export interface GifWriter {
    writeFrame(
      index: Uint8Array,
      width: number,
      height: number,
      opts?: {
        palette?: number[][];
        delay?: number;
        transparent?: boolean;
        transparentIndex?: number;
      },
    ): void;
    finish(): void;
    bytes(): Uint8Array;
  }
  export function GIFEncoder(): GifWriter;
  export function quantize(
    rgba: Uint8Array | Uint8ClampedArray,
    maxColors: number,
    opts?: { format?: 'rgb565' | 'rgb444' | 'rgba4444'; oneBitAlpha?: boolean | number },
  ): number[][];
  export function applyPalette(
    rgba: Uint8Array | Uint8ClampedArray,
    palette: number[][],
    format?: 'rgb565' | 'rgb444' | 'rgba4444',
  ): Uint8Array;
}

declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  export interface HeifImageHandle {
    get_width(): number;
    get_height(): number;
    is_primary(): boolean;
    has_alpha_channel(): boolean;
    display(
      imageData: { data: Uint8ClampedArray; width: number; height: number },
      callback: (result: { data: Uint8ClampedArray; width: number; height: number } | null) => void,
    ): void;
    free(): void;
  }
  export interface HeifDecoderInstance {
    decode(data: Uint8Array): HeifImageHandle[];
  }
  export interface LibHeifModule {
    HeifDecoder: new () => HeifDecoderInstance;
  }
  export default function initLibHeif(options?: Record<string, unknown>): Promise<LibHeifModule>;
}

declare module '@jsquash/avif/codec/enc/avif_enc.js' {
  const factory: (opts?: Record<string, unknown>) => Promise<{
    encode(
      data: Uint8Array,
      width: number,
      height: number,
      options: Record<string, unknown>,
    ): Uint8Array | null;
  }>;
  export default factory;
}

declare module '@jsquash/avif/codec/dec/avif_dec.js' {
  const factory: (opts?: Record<string, unknown>) => Promise<{
    decode(data: Uint8Array): ImageData | null;
  }>;
  export default factory;
}

declare module '@jsquash/jxl/codec/enc/jxl_enc.js' {
  const factory: (opts?: Record<string, unknown>) => Promise<{
    encode(
      data: Uint8ClampedArray | Uint8Array,
      width: number,
      height: number,
      options: Record<string, unknown>,
    ): Uint8Array | null;
  }>;
  export default factory;
}

declare module '@jsquash/jxl/codec/dec/jxl_dec.js' {
  const factory: (opts?: Record<string, unknown>) => Promise<{
    decode(data: Uint8Array): ImageData | null;
  }>;
  export default factory;
}

declare module '@jsquash/webp/codec/enc/webp_enc.js' {
  const factory: (opts?: Record<string, unknown>) => Promise<{
    encode(
      data: Uint8Array,
      width: number,
      height: number,
      options: Record<string, unknown>,
    ): Uint8Array | null;
  }>;
  export default factory;
}

declare module '@jsquash/webp/codec/dec/webp_dec.js' {
  const factory: (opts?: Record<string, unknown>) => Promise<{
    decode(data: Uint8Array): ImageData | null;
  }>;
  export default factory;
}

declare module '@jsquash/jpeg/codec/enc/mozjpeg_enc.js' {
  const factory: (opts?: Record<string, unknown>) => Promise<{
    encode(
      data: Uint8Array,
      width: number,
      height: number,
      options: Record<string, unknown>,
    ): Uint8Array | null;
  }>;
  export default factory;
}

declare module '@jsquash/jpeg/codec/dec/mozjpeg_dec.js' {
  const factory: (opts?: Record<string, unknown>) => Promise<{
    decode(data: Uint8Array): ImageData | null;
  }>;
  export default factory;
}

declare module '@jsquash/oxipng/codec/pkg/squoosh_oxipng.js' {
  export default function init(moduleOrPath?: string | URL | Response): Promise<unknown>;
  export function optimise(
    data: Uint8Array,
    level: number,
    interlace: boolean,
    optimiseAlpha: boolean,
  ): Uint8Array;
  export function optimise_raw(
    data: Uint8ClampedArray | Uint8Array,
    width: number,
    height: number,
    level: number,
    interlace: boolean,
    optimiseAlpha: boolean,
  ): Uint8Array;
}
