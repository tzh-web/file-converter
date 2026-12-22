/**
 * Output staging layer backed by Origin Private File System (OPFS) when available,
 * with seamless fallback to in-memory Blobs.
 *
 * Storing converted outputs in OPFS keeps large batch conversions (tens or hundreds of
 * big files) out of the JavaScript heap until the user downloads or exports a ZIP.
 */

export class OutputStorage {
  private dirHandle: FileSystemDirectoryHandle | null = null;
  private initPromise: Promise<boolean> | null = null;
  private opfsAvailable = false;
  private memoryStore = new Map<string, { blob: Blob; mime: string }>();
  private totalStoredBytes = 0;
  private byteSizes = new Map<string, number>();

  async init(): Promise<boolean> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      try {
        if (
          typeof navigator !== 'undefined' &&
          navigator.storage &&
          typeof navigator.storage.getDirectory === 'function'
        ) {
          const root = await navigator.storage.getDirectory();
          this.dirHandle = await root.getDirectoryHandle('pixelforge-staging', {
            create: true,
          });
          // Verify write capability (some private windows expose getDirectory but reject createWritable)
          const probe = await this.dirHandle.getFileHandle('.probe', { create: true });
          const writable = await probe.createWritable();
          await writable.write(new Uint8Array([1]));
          await writable.close();
          await this.dirHandle.removeEntry('.probe');
          this.opfsAvailable = true;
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
    return this.opfsAvailable;
  }

  getTotalStoredBytes(): number {
    return this.totalStoredBytes;
  }

  async save(key: string, buffer: ArrayBuffer, mime: string): Promise<void> {
    await this.init();
    const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
    const prevSize = this.byteSizes.get(safeKey) ?? 0;
    this.totalStoredBytes -= prevSize;

    if (this.opfsAvailable && this.dirHandle) {
      try {
        const handle = await this.dirHandle.getFileHandle(safeKey, { create: true });
        const writable = await handle.createWritable();
        await writable.write(buffer);
        await writable.close();
        this.byteSizes.set(safeKey, buffer.byteLength);
        this.totalStoredBytes += buffer.byteLength;
        return;
      } catch {
        // Fallback to memory if OPFS quota is reached
      }
    }

    const blob = new Blob([buffer], { type: mime });
    this.memoryStore.set(safeKey, { blob, mime });
    this.byteSizes.set(safeKey, buffer.byteLength);
    this.totalStoredBytes += buffer.byteLength;
  }

  async readBlob(key: string, mime: string): Promise<Blob | null> {
    const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
    const mem = this.memoryStore.get(safeKey);
    if (mem) return mem.blob;

    if (this.opfsAvailable && this.dirHandle) {
      try {
        const handle = await this.dirHandle.getFileHandle(safeKey);
        const file = await handle.getFile();
        return mime ? file.slice(0, file.size, mime) : file;
      } catch {
        return null;
      }
    }
    return null;
  }

  async readUint8Array(key: string): Promise<Uint8Array | null> {
    const blob = await this.readBlob(key, '');
    if (!blob) return null;
    const buf = await blob.arrayBuffer();
    return new Uint8Array(buf);
  }

  async remove(key: string): Promise<void> {
    const safeKey = key.replace(/[^a-zA-Z0-9._-]/g, '_');
    const prev = this.byteSizes.get(safeKey) ?? 0;
    this.totalStoredBytes = Math.max(0, this.totalStoredBytes - prev);
    this.byteSizes.delete(safeKey);
    this.memoryStore.delete(safeKey);

    if (this.opfsAvailable && this.dirHandle) {
      try {
        await this.dirHandle.removeEntry(safeKey);
      } catch {
        // Entry may not exist
      }
    }
  }

  async clearAll(): Promise<void> {
    this.memoryStore.clear();
    this.byteSizes.clear();
    this.totalStoredBytes = 0;

    if (this.opfsAvailable && this.dirHandle) {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry('pixelforge-staging', { recursive: true });
        this.dirHandle = await root.getDirectoryHandle('pixelforge-staging', {
          create: true,
        });
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

export const outputStorage = new OutputStorage();
