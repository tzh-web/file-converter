import type {
  ConversionOptions,
  EngineSettings,
  FileItem,
  WorkerConvertRequest,
  WorkerResponseMessage,
  WorkerResultMessage,
} from '../types/converter';
import { rasterizePdfPage } from './pdfRasterizer';
import { rasterizeSvgFile } from './svgRasterizer';

interface QueuedJob {
  item: FileItem;
  options: ConversionOptions;
  estimatedMB: number;
  onProgress: (stage: string, progress: number) => void;
  resolve: (result: WorkerResultMessage) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  currentJobId: string | null;
  currentEstimatedMB: number;
}

export interface PoolTelemetry {
  activeWorkers: number;
  maxWorkers: number;
  activeMemoryMB: number;
  budgetMemoryMB: number;
  queuedJobs: number;
  throttledForMemory: boolean;
}

/**
 * Memory-budgeted parallel Web Worker pool.
 *
 * - Runs single-threaded WASM codecs across N independent Web Workers (true multi-core batch speed
 *   with ZERO SharedArrayBuffer / COOP / COEP header requirements).
 * - Estimates uncompressed pixel working memory per image and automatically throttles concurrency
 *   when big files (e.g. 50MP+ or 80MB+ TIFF/PNG/HEIC) are in flight so the browser tab never OOMs.
 */
export class ConversionWorkerPool {
  private slots: WorkerSlot[] = [];
  private queue: QueuedJob[] = [];
  private activeJobs = new Map<string, QueuedJob>();
  private settings: EngineSettings;
  private telemetryListener: ((t: PoolTelemetry) => void) | null = null;

  constructor(settings: EngineSettings) {
    this.settings = { ...settings };
  }

  onTelemetry(listener: (t: PoolTelemetry) => void): void {
    this.telemetryListener = listener;
    this.emitTelemetry(false);
  }

  updateSettings(next: EngineSettings): void {
    this.settings = {
      maxWorkers: Math.max(1, Math.min(8, next.maxWorkers)),
      memoryBudgetMB: Math.max(256, Math.min(4096, next.memoryBudgetMB)),
    };
    this.pruneIdleWorkers();
    this.drainQueue();
  }

  getSettings(): EngineSettings {
    return { ...this.settings };
  }

  estimateWorkingMemoryMB(item: FileItem): number {
    if (item.width && item.height) {
      // Decoded RGBA + working canvas + encoder buffer (~3x raw RGBA)
      const rawRgbaBytes = item.width * item.height * 4;
      const workingBytes = rawRgbaBytes * 3 + item.size;
      return Math.max(16, Math.round(workingBytes / (1024 * 1024)));
    }
    // Conservative fallback when dimensions aren't parsed yet (e.g. HEIC/TIFF/AVIF)
    const multiplier = item.detectedFormat === 'tiff' || item.detectedFormat === 'bmp' ? 3 : 8;
    return Math.max(24, Math.min(900, Math.round((item.size * multiplier) / (1024 * 1024))));
  }

  enqueue(
    item: FileItem,
    options: ConversionOptions,
    onProgress: (stage: string, progress: number) => void,
  ): Promise<WorkerResultMessage> {
    const estimatedMB = this.estimateWorkingMemoryMB(item);
    return new Promise<WorkerResultMessage>((resolve, reject) => {
      this.queue.push({
        item,
        options: { ...options, icoSizes: [...options.icoSizes] },
        estimatedMB,
        onProgress,
        resolve,
        reject,
      });
      this.drainQueue();
    });
  }

  cancelQueued(jobId?: string): void {
    if (jobId) {
      const idx = this.queue.findIndex((j) => j.item.id === jobId);
      if (idx >= 0) {
        const [removed] = this.queue.splice(idx, 1);
        removed.reject(new Error('Cancelled by user.'));
      }
    } else {
      while (this.queue.length > 0) {
        const removed = this.queue.shift()!;
        removed.reject(new Error('Batch cancelled.'));
      }
    }
    this.emitTelemetry(false);
  }

  terminateAll(): void {
    this.cancelQueued();
    for (const slot of this.slots) {
      slot.worker.terminate();
    }
    this.slots = [];
    this.activeJobs.clear();
    this.emitTelemetry(false);
  }

  private getActiveMemoryMB(): number {
    return this.slots.reduce((sum, s) => sum + (s.busy ? s.currentEstimatedMB : 0), 0);
  }

  private getActiveCount(): number {
    return this.slots.reduce((sum, s) => sum + (s.busy ? 1 : 0), 0);
  }

  private createSlot(): WorkerSlot {
    const worker = new Worker(new URL('./convert.worker.ts', import.meta.url), {
      type: 'module',
    });
    const slot: WorkerSlot = {
      worker,
      busy: false,
      currentJobId: null,
      currentEstimatedMB: 0,
    };

    worker.onmessage = (event: MessageEvent<WorkerResponseMessage>) => {
      const msg = event.data;
      const job = this.activeJobs.get(msg.jobId);
      if (!job) return;

      if (msg.type === 'progress') {
        job.onProgress(msg.stage, msg.progress);
        return;
      }

      this.activeJobs.delete(msg.jobId);
      slot.busy = false;
      slot.currentJobId = null;
      slot.currentEstimatedMB = 0;

      if (msg.type === 'result') {
        job.resolve(msg);
      } else {
        job.reject(new Error(msg.error));
      }

      this.pruneIdleWorkers();
      this.drainQueue();
    };

    worker.onerror = (err) => {
      const jobId = slot.currentJobId;
      if (jobId) {
        const job = this.activeJobs.get(jobId);
        this.activeJobs.delete(jobId);
        if (job) {
          job.reject(new Error(err.message || 'Worker crashed while processing image.'));
        }
      }
      // Replace crashed worker cleanly
      slot.worker.terminate();
      this.slots = this.slots.filter((s) => s !== slot);
      this.drainQueue();
    };

    this.slots.push(slot);
    return slot;
  }

  private pruneIdleWorkers(): void {
    while (this.slots.length > this.settings.maxWorkers) {
      const idleIdx = this.slots.findIndex((s) => !s.busy);
      if (idleIdx === -1) break;
      const [removed] = this.slots.splice(idleIdx, 1);
      removed.worker.terminate();
    }
  }

  private drainQueue(): void {
    let throttled = false;

    while (this.queue.length > 0) {
      const activeCount = this.getActiveCount();
      if (activeCount >= this.settings.maxWorkers) break;

      const nextJob = this.queue[0];
      const activeMem = this.getActiveMemoryMB();

      // Always allow at least 1 job to run (even if a massive image exceeds budget alone),
      // otherwise wait until active memory + next job fits within budget.
      if (activeCount > 0 && activeMem + nextJob.estimatedMB > this.settings.memoryBudgetMB) {
        throttled = true;
        break;
      }

      const job = this.queue.shift()!;
      let slot = this.slots.find((s) => !s.busy);
      if (!slot) {
        slot = this.createSlot();
      }

      slot.busy = true;
      slot.currentJobId = job.item.id;
      slot.currentEstimatedMB = job.estimatedMB;
      this.activeJobs.set(job.item.id, job);

      this.dispatchToSlot(slot, job);
    }

    this.emitTelemetry(throttled);
  }

  private async dispatchToSlot(slot: WorkerSlot, job: QueuedJob): Promise<void> {
    try {
      job.onProgress('Reading file buffer', 5);

      let preDecodedRgba: ArrayBuffer | undefined;
      let preDecodedWidth: number | undefined;
      let preDecodedHeight: number | undefined;
      let buffer: ArrayBuffer;

      if (job.item.detectedFormat === 'svg') {
        job.onProgress('Rasterizing SVG vector', 12);
        const raster = await rasterizeSvgFile(job.item.file, job.options);
        preDecodedRgba = raster.rgba;
        preDecodedWidth = raster.width;
        preDecodedHeight = raster.height;
        buffer = new ArrayBuffer(0);
      } else if (job.item.detectedFormat === 'pdf') {
        const pageNum = job.item.pdfPage ?? 1;
        job.onProgress(`Rendering PDF page ${pageNum} (${job.options.pdfDpi} DPI)`, 12);
        const raster = await rasterizePdfPage(
          job.item.file,
          pageNum,
          job.options.pdfDpi,
          job.options.matteColor,
        );
        preDecodedRgba = raster.rgba;
        preDecodedWidth = raster.width;
        preDecodedHeight = raster.height;
        buffer = new ArrayBuffer(0);
      } else {
        buffer = await job.item.file.arrayBuffer();
      }

      const request: WorkerConvertRequest = {
        type: 'convert',
        jobId: job.item.id,
        fileName: job.item.name,
        inputFormat: job.item.detectedFormat,
        inputMime: job.item.file.type,
        buffer,
        preDecodedRgba,
        preDecodedWidth,
        preDecodedHeight,
        rotation: job.item.rotation,
        options: job.options,
      };

      const transferables: Transferable[] = [buffer];
      if (preDecodedRgba) {
        transferables.push(preDecodedRgba);
      }

      slot.worker.postMessage(request, transferables);
    } catch (err) {
      this.activeJobs.delete(job.item.id);
      slot.busy = false;
      slot.currentJobId = null;
      slot.currentEstimatedMB = 0;
      job.reject(err instanceof Error ? err : new Error(String(err)));
      this.drainQueue();
    }
  }

  private emitTelemetry(throttledForMemory: boolean): void {
    this.telemetryListener?.({
      activeWorkers: this.getActiveCount(),
      maxWorkers: this.settings.maxWorkers,
      activeMemoryMB: this.getActiveMemoryMB(),
      budgetMemoryMB: this.settings.memoryBudgetMB,
      queuedJobs: this.queue.length,
      throttledForMemory,
    });
  }
}
