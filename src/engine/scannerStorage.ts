import type { RotationDegrees } from '../types/converter';
import {
  DEFAULT_INSET_QUAD,
  DEFAULT_SCAN_SETTINGS,
  cloneQuad,
  cloneSettings,
  isValidQuad,
  type ScanEdgeSegment,
  type ScanEnhanceSettings,
  type ScanExportQuality,
  type ScanQuad,
} from './scannerMath';

export interface ScannerPageRecord {
  id: string;
  name: string;
  sourceKey: string;
  sourceMime: string;
  thumbKey: string;
  sourceWidth: number;
  sourceHeight: number;
  rotation: RotationDegrees;
  quad: ScanQuad;
  edges: ScanEdgeSegment[];
  settings: ScanEnhanceSettings;
  createdAt: number;
}

export interface ScannerSessionManifest {
  version: 1;
  docName: string;
  activePageId: string | null;
  exportPageSize: 'a4' | 'letter' | 'fit';
  exportQuality: ScanExportQuality;
  pages: ScannerPageRecord[];
  updatedAt: number;
}

const SESSION_DIR_NAME = 'pixelforge-scanner-session';
const MANIFEST_KEY = 'manifest.json';

function defaultDocName(): string {
  const stamp = new Date().toISOString().slice(0, 10);
  return `Scanned-Document-${stamp}`;
}

export function createEmptyManifest(): ScannerSessionManifest {
  return {
    version: 1,
    docName: defaultDocName(),
    activePageId: null,
    exportPageSize: 'a4',
    exportQuality: 'print',
    pages: [],
    updatedAt: Date.now(),
  };
}

function sanitizeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function sanitizeManifest(raw: unknown): ScannerSessionManifest {
  if (!raw || typeof raw !== 'object') return createEmptyManifest();
  const obj = raw as Partial<ScannerSessionManifest>;
  if (obj.version !== 1 || !Array.isArray(obj.pages)) return createEmptyManifest();

  const pages: ScannerPageRecord[] = [];
  for (const p of obj.pages) {
    if (!p || typeof p !== 'object') continue;
    const rec = p as Partial<ScannerPageRecord>;
    if (!rec.id || !rec.sourceKey || !rec.thumbKey) continue;

    const quad =
      Array.isArray(rec.quad) && rec.quad.length === 4 && isValidQuad(rec.quad as ScanQuad)
        ? cloneQuad(rec.quad as ScanQuad)
        : cloneQuad(DEFAULT_INSET_QUAD);
    const settings: ScanEnhanceSettings = rec.settings
      ? {
          filter: rec.settings.filter ?? DEFAULT_SCAN_SETTINGS.filter,
          contrast: Number.isFinite(rec.settings.contrast) ? rec.settings.contrast : 0,
          brightness: Number.isFinite(rec.settings.brightness) ? rec.settings.brightness : 0,
          sharpen: Number.isFinite(rec.settings.sharpen) ? rec.settings.sharpen : 35,
          aspectPreset: rec.settings.aspectPreset ?? 'auto',
        }
      : cloneSettings(DEFAULT_SCAN_SETTINGS);

    pages.push({
      id: String(rec.id),
      name: typeof rec.name === 'string' && rec.name ? rec.name : 'page.jpg',
      sourceKey: String(rec.sourceKey),
      sourceMime: typeof rec.sourceMime === 'string' && rec.sourceMime ? rec.sourceMime : 'image/jpeg',
      thumbKey: String(rec.thumbKey),
      sourceWidth: Number(rec.sourceWidth) || 0,
      sourceHeight: Number(rec.sourceHeight) || 0,
      rotation:
        rec.rotation === 90 || rec.rotation === 180 || rec.rotation === 270 ? rec.rotation : 0,
      quad,
      edges: Array.isArray(rec.edges) ? rec.edges.slice(0, 28) : [],
      settings,
      createdAt: Number(rec.createdAt) || Date.now(),
    });
  }

  const exportPageSize =
    obj.exportPageSize === 'a4' || obj.exportPageSize === 'letter' || obj.exportPageSize === 'fit'
      ? obj.exportPageSize
      : 'a4';
  const exportQuality =
    obj.exportQuality === 'compact' || obj.exportQuality === 'print' || obj.exportQuality === 'max'
      ? obj.exportQuality
      : 'print';

  const activePageId =
    typeof obj.activePageId === 'string' && pages.some((p) => p.id === obj.activePageId)
      ? obj.activePageId
      : pages[0]?.id ?? null;

  return {
    version: 1,
    docName: typeof obj.docName === 'string' && obj.docName.trim() ? obj.docName.trim() : defaultDocName(),
    activePageId,
    exportPageSize,
    exportQuality,
    pages,
    updatedAt: Number(obj.updatedAt) || Date.now(),
  };
}

/**
 * OPFS-backed persistent storage for PixelForge's multi-page CamScanner session,
 * isolated inside `pixelforge-scanner-session` with seamless in-memory fallback.
 * Serializes manifest writes so rapid corner/filter edits never race on `createWritable()`.
 */
export class ScannerSessionStorage {
  private dirHandle: FileSystemDirectoryHandle | null = null;
  private initPromise: Promise<boolean> | null = null;
  private opfsAvailable = false;
  private fallbackUsed = false;
  private memoryBlobs = new Map<string, Blob>();
  private opQueue: Promise<void> = Promise.resolve();

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async refreshDirHandle(): Promise<FileSystemDirectoryHandle | null> {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== 'function'
    ) {
      this.dirHandle = null;
      this.opfsAvailable = false;
      return null;
    }
    const root = await navigator.storage.getDirectory();
    const handle = await root.getDirectoryHandle(SESSION_DIR_NAME, { create: true });
    this.dirHandle = handle;
    return handle;
  }

  async init(): Promise<boolean> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      try {
        const handle = await this.refreshDirHandle();
        if (handle) {
          const probe = await handle.getFileHandle('.probe', { create: true });
          const writable = await probe.createWritable();
          await writable.write(new Uint8Array([1]));
          await writable.close();
          await handle.removeEntry('.probe');
          this.opfsAvailable = true;
          this.fallbackUsed = false;
          return true;
        }
      } catch {
        this.dirHandle = null;
        this.opfsAvailable = false;
      }
      return false;
    })();
    return this.initPromise;
  }

  isUsingOpfs(): boolean {
    return this.opfsAvailable && !this.fallbackUsed;
  }

  private async writeBytesToOpfs(safeKey: string, bytes: Uint8Array): Promise<boolean> {
    if (!this.opfsAvailable) return false;
    // Copy into a dedicated ArrayBuffer view to avoid SharedArrayBuffer/offset issues in writable.write()
    const payload = new Uint8Array(bytes.byteLength);
    payload.set(bytes);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const dir =
          attempt === 0 && this.dirHandle ? this.dirHandle : await this.refreshDirHandle();
        if (!dir) return false;
        const handle = await dir.getFileHandle(safeKey, { create: true });
        const writable = await handle.createWritable();
        await writable.write(payload);
        await writable.close();
        return true;
      } catch {
        if (attempt === 0) {
          this.dirHandle = null;
        }
      }
    }
    return false;
  }

  async saveBlob(key: string, blob: Blob): Promise<void> {
    await this.init();
    const safeKey = sanitizeKey(key);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const mime = blob.type || 'application/octet-stream';
    await this.enqueueOp(async () => {
      const wroteOpfs = await this.writeBytesToOpfs(safeKey, bytes);
      if (wroteOpfs) {
        this.memoryBlobs.delete(safeKey);
        return;
      }
      this.fallbackUsed = true;
      this.memoryBlobs.set(safeKey, new Blob([bytes], { type: mime }));
    });
  }

  async readBlob(key: string, mime?: string): Promise<Blob | null> {
    await this.init();
    await this.opQueue;
    const safeKey = sanitizeKey(key);
    const mem = this.memoryBlobs.get(safeKey);
    if (mem) return mime ? mem.slice(0, mem.size, mime) : mem;

    if (this.opfsAvailable) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const dir =
            attempt === 0 && this.dirHandle ? this.dirHandle : await this.refreshDirHandle();
          if (!dir) return null;
          const handle = await dir.getFileHandle(safeKey);
          const file = await handle.getFile();
          return mime ? file.slice(0, file.size, mime) : file;
        } catch {
          if (attempt === 0) {
            this.dirHandle = null;
          }
        }
      }
    }
    return null;
  }

  async removeBlob(key: string): Promise<void> {
    await this.init();
    const safeKey = sanitizeKey(key);
    await this.enqueueOp(async () => {
      this.memoryBlobs.delete(safeKey);
      if (this.opfsAvailable && this.dirHandle) {
        try {
          await this.dirHandle.removeEntry(safeKey);
        } catch {
          // Entry may not exist
        }
      }
    });
  }

  async loadManifest(): Promise<ScannerSessionManifest> {
    await this.init();
    const blob = await this.readBlob(MANIFEST_KEY, 'application/json');
    if (!blob) return createEmptyManifest();
    try {
      const text = await blob.text();
      return sanitizeManifest(JSON.parse(text));
    } catch {
      return createEmptyManifest();
    }
  }

  saveManifest(manifest: ScannerSessionManifest): Promise<void> {
    const snapshot = JSON.stringify({ ...manifest, updatedAt: Date.now() });
    const bytes = new TextEncoder().encode(snapshot);
    return this.init().then(() =>
      this.enqueueOp(async () => {
        const wroteOpfs = await this.writeBytesToOpfs(MANIFEST_KEY, bytes);
        if (wroteOpfs) {
          this.memoryBlobs.delete(MANIFEST_KEY);
          return;
        }
        this.fallbackUsed = true;
        this.memoryBlobs.set(MANIFEST_KEY, new Blob([bytes], { type: 'application/json' }));
      }),
    );
  }

  async flush(): Promise<void> {
    await this.opQueue;
  }

  async clearSession(): Promise<void> {
    await this.init();
    await this.enqueueOp(async () => {
      this.memoryBlobs.clear();
      this.fallbackUsed = false;
      if (
        typeof navigator !== 'undefined' &&
        navigator.storage &&
        typeof navigator.storage.getDirectory === 'function'
      ) {
        try {
          const root = await navigator.storage.getDirectory();
          await root.removeEntry(SESSION_DIR_NAME, { recursive: true });
        } catch {
          // Directory may not exist yet
        }
        try {
          const handle = await this.refreshDirHandle();
          this.opfsAvailable = handle !== null;
        } catch {
          this.dirHandle = null;
          this.opfsAvailable = false;
        }
      }
    });
  }
}

export const scannerStorage = new ScannerSessionStorage();
