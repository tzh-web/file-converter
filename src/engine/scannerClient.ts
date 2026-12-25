import {
  detectDocumentQuadFromRgba,
  warpAndEnhanceCpu,
  type QuadDetectionResult,
  type ScanEnhanceSettings,
  type ScanQuad,
} from './scannerMath';
import type {
  ScannerWorkerRequest,
  ScannerWorkerResponse,
} from './scanner.worker';

interface PendingJob {
  resolve: (value: ScannerWorkerResponse) => void;
  reject: (err: Error) => void;
}

/**
 * Async client managing a single reusable Scanner Web Worker with zero-copy
 * Transferable ArrayBuffers, automatic respawn on unexpected termination,
 * and seamless in-thread fallback so edge detection and CPU warp never fail.
 */
export class ScannerWorkerClient {
  private worker: Worker | null = null;
  private nextJobId = 1;
  private pending = new Map<number, PendingJob>();
  private scratchCanvas: HTMLCanvasElement | null = null;
  private disposed = false;

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error('Scanner worker client has been disposed.');
    }
    if (!this.worker) {
      const worker = new Worker(new URL('./scanner.worker.ts', import.meta.url), {
        type: 'module',
      });
      worker.onmessage = (event: MessageEvent<ScannerWorkerResponse>) => {
        const msg = event.data;
        const job = this.pending.get(msg.jobId);
        if (!job) return;
        this.pending.delete(msg.jobId);
        if (msg.type === 'error') {
          job.reject(new Error(msg.error));
        } else {
          job.resolve(msg);
        }
      };
      worker.onerror = (err) => {
        const message = err.message || 'Scanner worker crashed unexpectedly.';
        console.warn('[PixelForge Scanner] Worker error event:', {
          message,
          filename: err.filename,
          lineno: err.lineno,
          colno: err.colno,
        });
        for (const [id, job] of this.pending) {
          this.pending.delete(id);
          job.reject(new Error(message));
        }
        worker.terminate();
        if (this.worker === worker) {
          this.worker = null;
        }
      };
      this.worker = worker;
    }
    return this.worker;
  }

  private getScratchCanvas(w: number, h: number): HTMLCanvasElement {
    if (!this.scratchCanvas) {
      this.scratchCanvas = document.createElement('canvas');
    }
    if (this.scratchCanvas.width !== w) this.scratchCanvas.width = w;
    if (this.scratchCanvas.height !== h) this.scratchCanvas.height = h;
    return this.scratchCanvas;
  }

  private sendRequest(
    req: ScannerWorkerRequest,
    transfer: Transferable[],
  ): Promise<ScannerWorkerResponse> {
    const worker = this.ensureWorker();
    return new Promise((resolve, reject) => {
      this.pending.set(req.jobId, { resolve, reject });
      try {
        worker.postMessage(req, transfer);
      } catch (err) {
        this.pending.delete(req.jobId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async detectQuadFromCanvas(
    source: HTMLCanvasElement | HTMLVideoElement,
    maxSide = 320,
  ): Promise<QuadDetectionResult> {
    const srcW =
      source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const srcH =
      source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    if (srcW < 16 || srcH < 16) {
      throw new Error('Source frame is too small for document edge detection.');
    }

    const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
    const w = Math.max(24, Math.round(srcW * scale));
    const h = Math.max(24, Math.round(srcH * scale));

    const canvas = this.getScratchCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable for edge detection.');
    }
    ctx.drawImage(source, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    const buffer = imgData.data.buffer.slice(0) as ArrayBuffer;

    const jobId = this.nextJobId++;
    try {
      const resp = await this.sendRequest(
        {
          type: 'detect-quad',
          jobId,
          rgbaBuffer: buffer,
          width: w,
          height: h,
        },
        [buffer],
      );

      if (resp.type !== 'detect-quad-result') {
        throw new Error('Unexpected response from scanner worker.');
      }
      return resp.result;
    } catch (err) {
      console.warn(
        '[PixelForge Scanner] Worker failed, using in-thread edge-detection fallback:',
        err,
      );
      return detectDocumentQuadFromRgba(imgData.data, w, h);
    }
  }

  async processPageCpu(
    sourceCanvas: HTMLCanvasElement,
    quad: ScanQuad,
    settings: ScanEnhanceSettings,
    maxOutputEdge: number,
  ): Promise<ImageData> {
    const srcW = sourceCanvas.width;
    const srcH = sourceCanvas.height;
    const ctx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable for CPU scan processing.');
    }
    const srcData = ctx.getImageData(0, 0, srcW, srcH);
    const buffer = srcData.data.buffer.slice(0) as ArrayBuffer;

    const jobId = this.nextJobId++;
    try {
      const resp = await this.sendRequest(
        {
          type: 'process-cpu',
          jobId,
          rgbaBuffer: buffer,
          width: srcW,
          height: srcH,
          quad,
          settings,
          maxOutputEdge,
        },
        [buffer],
      );

      if (resp.type !== 'process-cpu-result') {
        throw new Error('Unexpected CPU processing response from scanner worker.');
      }
      return new ImageData(new Uint8ClampedArray(resp.rgbaBuffer), resp.width, resp.height);
    } catch (err) {
      console.warn(
        '[PixelForge Scanner] Worker failed, using in-thread CPU processing fallback:',
        err,
      );
      const out = warpAndEnhanceCpu(srcData.data, srcW, srcH, quad, settings, maxOutputEdge);
      return new ImageData(new Uint8ClampedArray(out.rgba), out.width, out.height);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const [id, job] of this.pending) {
      this.pending.delete(id);
      job.reject(new Error('Scanner worker disposed.'));
    }
    this.worker?.terminate();
    this.worker = null;
    if (this.scratchCanvas) {
      this.scratchCanvas.width = 0;
      this.scratchCanvas.height = 0;
      this.scratchCanvas = null;
    }
  }
}

export const scannerWorkerClient = new ScannerWorkerClient();
