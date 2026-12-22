import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import type { FileItem } from '../types/converter';
import { outputStorage } from './storage';

const ALREADY_COMPRESSED_EXTS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'avif',
  'jxl',
  'gif',
  'ico',
  'pdf',
]);

/**
 * Streams completed files one-by-one from OPFS/Blob storage into a ZIP archive.
 * Uses ZipPassThrough (zero-recompression store) for already-compressed image formats so
 * zipping hundreds of megabytes completes almost instantaneously without CPU spikes.
 */
export async function createStreamingZip(
  items: FileItem[],
  onProgress?: (completed: number, total: number) => void,
): Promise<Blob> {
  const readyItems = items.filter((i) => i.status === 'done' && i.storageKey && i.outputName);
  if (readyItems.length === 0) {
    throw new Error('No converted files available for ZIP export.');
  }

  const chunks: Uint8Array[] = [];
  let finishResolve!: () => void;
  let finishReject!: (err: Error) => void;
  const donePromise = new Promise<void>((resolve, reject) => {
    finishResolve = resolve;
    finishReject = reject;
  });

  const zip = new Zip((err, data, final) => {
    if (err) {
      finishReject(err);
      return;
    }
    if (data && data.byteLength > 0) {
      chunks.push(data);
    }
    if (final) {
      finishResolve();
    }
  });

  const usedNames = new Map<string, number>();

  for (let idx = 0; idx < readyItems.length; idx++) {
    const item = readyItems[idx];
    const bytes = await outputStorage.readUint8Array(item.storageKey!);
    if (!bytes) continue;

    // Deduplicate colliding output filenames cleanly
    const uniqueName = deduplicateFileName(item.outputName!, usedNames);
    const ext = uniqueName.split('.').pop()?.toLowerCase() ?? '';
    const isCompressed = ALREADY_COMPRESSED_EXTS.has(ext);

    const entry = isCompressed
      ? new ZipPassThrough(uniqueName)
      : new ZipDeflate(uniqueName, { level: 6 });

    zip.add(entry);

    // Push in 2 MB slices to avoid blocking the main thread on very large outputs
    const SLICE = 2 * 1024 * 1024;
    for (let offset = 0; offset < bytes.byteLength; offset += SLICE) {
      const end = Math.min(offset + SLICE, bytes.byteLength);
      const isLast = end >= bytes.byteLength;
      entry.push(bytes.subarray(offset, end), isLast);
      if (!isLast) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    if (bytes.byteLength === 0) {
      entry.push(new Uint8Array(0), true);
    }

    onProgress?.(idx + 1, readyItems.length);
  }

  zip.end();
  await donePromise;

  const blobParts: BlobPart[] = chunks.map(
    (c) => c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer,
  );
  return new Blob(blobParts, { type: 'application/zip' });
}

function deduplicateFileName(name: string, seen: Map<string, number>): string {
  const lower = name.toLowerCase();
  const count = seen.get(lower) ?? 0;
  seen.set(lower, count + 1);
  if (count === 0) return name;

  const dotIdx = name.lastIndexOf('.');
  if (dotIdx <= 0) return `${name}-${count}`;
  return `${name.slice(0, dotIdx)}-${count}${name.slice(dotIdx)}`;
}
