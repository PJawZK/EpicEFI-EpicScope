import xxhash from 'xxhash-wasm';
import { streamEtlContainer, type EtlDecodeMetrics } from '../../../../core/parsers/etl/etl-container';

const CACHE_ROOT = 'epicscope-etl-decoded-v1';
const DATA_FILE = 'recording.mlvlg';
const MANIFEST = 'complete.json';

interface DecodedEntry extends EtlDecodeMetrics {
  readonly sha256: string;
  readonly decodedHash: string;
}
interface SyncWriter {
  write(bytes: Uint8Array<ArrayBuffer>, options: {at: number}): number;
  flush(): void;
  close(): void;
}
type SyncCapableHandle = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncWriter>;
};

/** Chromium can write directly from a dedicated worker. Main-thread fallback uses
 * the asynchronous writable API, which publishes its file on close. */
async function openWriter(handle: SyncCapableHandle) {
  if (typeof document === 'undefined' && handle.createSyncAccessHandle) {
    const access = await handle.createSyncAccessHandle();
    let closed = false;
    const close = () => {
      if (!closed) {
        closed = true;
        access.close();
      }
    };
    return {
      write(bytes: Uint8Array<ArrayBuffer>, offset: number) {
        if (access.write(bytes, {at:offset}) !== bytes.byteLength) {
          throw new Error('OPFS returned a short write.');
        }
      },
      finish() {
        access.flush();
        close();
      },
      abort: close,
    };
  }
  if (!handle.createWritable) return undefined;
  const stream = await handle.createWritable();
  return {
    write: (bytes: Uint8Array<ArrayBuffer>) => stream.write(bytes),
    finish: () => stream.close(),
    abort: () => stream.abort(),
  };
}

function storageError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`ETL decoded storage write failed. Check available browser storage and disk space. ${message}`, {cause:error});
}

async function readManifest(dir: FileSystemDirectoryHandle, sha256: string): Promise<DecodedEntry | undefined> {
  const manifest = await (await dir.getFileHandle(MANIFEST)).getFile();
  if (manifest.size === 0 || manifest.size > 4096) return undefined;
  let result: DecodedEntry;
  try {
    result = JSON.parse(await manifest.text()) as DecodedEntry;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!result || result.sha256 !== sha256 || !Number.isSafeInteger(result.decodedBytes) || result.decodedBytes < 8
    || !Number.isSafeInteger(result.frameCount) || result.frameCount < 1
    || !Number.isSafeInteger(result.checkedFrames) || result.checkedFrames < 0 || result.checkedFrames > result.frameCount
    || typeof result.decodedHash !== 'string') return undefined;
  return result;
}

async function readEntry(dir: FileSystemDirectoryHandle, sha256: string, signal?: AbortSignal) {
  const result = await readManifest(dir, sha256);
  if (!result) return undefined;
  const file = await (await dir.getFileHandle(DATA_FILE)).getFile();
  if (file.size !== result.decodedBytes) return undefined;
  const hash = (await xxhash()).create64();
  for (let offset = 0; offset < file.size; offset += 2 * 1024 * 1024) {
    signal?.throwIfAborted();
    hash.update(new Uint8Array(await file.slice(offset, offset + 2 * 1024 * 1024).arrayBuffer()));
  }
  signal?.throwIfAborted();
  return hash.digest().toString(16) === result.decodedHash ? {...result, file} : undefined;
}

function isMissing(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError';
}

async function discard(root: FileSystemDirectoryHandle, key: string) {
  try {
    await root.removeEntry(key, {recursive:true});
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export async function expandEtlToStorage(bytes: Uint8Array, sha256: string, signal?: AbortSignal) {
  const storage = globalThis.navigator?.storage;
  const locks = globalThis.navigator?.locks;
  if (!storage?.getDirectory || !locks) return undefined;
  const openRoot = async () => (await storage.getDirectory()).getDirectoryHandle(CACHE_ROOT, {create:true});
  // Scope all lookups to the lock. A handle obtained before waiting could have
  // been invalidated by storage eviction while another import was running.
  return locks.request(CACHE_ROOT, signal ? {signal} : {}, async () => {
    signal?.throwIfAborted();
    let root: FileSystemDirectoryHandle;
    try {
      root = await openRoot();
    } catch {
      return undefined;
    }
    const cached = await root.getDirectoryHandle(sha256)
      .then(dir => readEntry(dir, sha256, signal))
      .catch(error => {
        signal?.throwIfAborted();
        if (isMissing(error)) return undefined;
        throw new Error('ETL decoded cache could not be read. Browser storage may be unavailable.', {cause:error});
      });
    if (cached) return {...cached, storage: 'reused' as const};

    // Reacquire the root in case browser eviction removed it during lookup.
    root = await openRoot().catch(error => {throw storageError(error);});
    for await (const [key, handle] of root.entries()) {
      if (handle.kind !== 'directory' || !/^[0-9a-f]{64}$/.test(key) || key === sha256) continue;
      const manifest = await readManifest(handle as FileSystemDirectoryHandle, key).catch(error => {
        if (isMissing(error)) return undefined;
        throw error;
      });
      if (!manifest) await discard(root, key);
    }
    await discard(root, sha256);
    let complete = false;
    let writer: Awaited<ReturnType<typeof openWriter>>;
    try {
      const dir = await root.getDirectoryHandle(sha256, {create:true}).catch(error => {throw storageError(error);});
      const handle = await dir.getFileHandle(DATA_FILE, {create:true}).catch(error => {throw storageError(error);});
      writer = await openWriter(handle).catch(error => {throw storageError(error);});
      if (!writer) return undefined;
      const hash = (await xxhash()).create64();
      let offset = 0;
      const metrics = await streamEtlContainer(bytes, async chunk => {
        signal?.throwIfAborted();
        try {
          await writer!.write(chunk, offset);
        } catch (error) {
          throw storageError(error);
        }
        hash.update(chunk);
        offset += chunk.byteLength;
      }, signal);
      signal?.throwIfAborted();
      try {
        await writer.finish();
        writer = undefined;
        const file = await handle.getFile();
        if (file.size !== metrics.decodedBytes) throw new Error('Decoded file size does not match the validated stream.');
        const entry: DecodedEntry = {...metrics, sha256, decodedHash:hash.digest().toString(16)};
        const manifest = await (await dir.getFileHandle(MANIFEST, {create:true})).createWritable();
        try {
          await manifest.write(JSON.stringify(entry));
          signal?.throwIfAborted();
          await manifest.close();
        } catch (error) {
          await manifest.abort().catch(() => undefined);
          throw error;
        }
        complete = true;
        return {...entry, file, storage: 'built' as const};
      } catch (error) {
        signal?.throwIfAborted();
        throw storageError(error);
      }
    } finally {
      if (!complete) {
        try {
          await writer?.abort();
        } finally {
          await discard(root, sha256);
        }
      }
    }
  });
}
