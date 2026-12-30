import { Decompress } from 'fzstd';
import xxhash from 'xxhash-wasm';
import { MLG_MAGIC } from '../mlg/mlg-format';

export const ETL_MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_MEMORY_PAYLOAD_BYTES = 32 * 1024 * 1024;
const BLOCKS_PER_FEED = 16;
const MAX_WINDOW_BYTES = 64 * 1024 * 1024;
const ZSTD_MAGIC = 0xfd2fb528;
const MAX_BLOCK_BYTES = 128 * 1024;

interface Frame {
  readonly end: number;
  readonly contentSize: number | undefined;
  readonly checksum: number | undefined;
  readonly feedEnds: readonly number[];
}

function readFrame(data: DataView, start: number): Frame {
  let offset = start;
  const requireBytes = (count: number): void => {
    if (offset + count > data.byteLength) {
      throw new Error(`Incomplete ETL Zstandard frame at compressed byte ${offset}.`);
    }
  };
  requireBytes(5);
  if (data.getUint32(offset, true) !== ZSTD_MAGIC) {
    throw new Error(`Unsupported ETL container at byte ${offset}. Expected a Zstandard frame.`);
  }
  offset += 4;
  const descriptor = data.getUint8(offset++);
  if (descriptor & 0x08) throw new Error('Unsupported reserved ETL frame flag.');
  const singleSegment = (descriptor & 0x20) !== 0;
  let windowSize: number | undefined;
  if (!singleSegment) {
    requireBytes(1);
    const window = data.getUint8(offset++);
    const base = 2 ** (10 + (window >>> 3));
    windowSize = base + (base / 8) * (window & 7);
  }
  const dictBytes = [0, 1, 2, 4][descriptor & 3]!;
  requireBytes(dictBytes);
  for (let i = 0; i < dictBytes; i++) {
    if (data.getUint8(offset++) !== 0) throw new Error('ETL frames with external Zstandard dictionaries are unsupported.');
  }
  const sizeFlag = descriptor >>> 6;
  const sizeBytes = sizeFlag === 0 && !singleSegment ? 0 : [1, 2, 4, 8][sizeFlag]!;
  requireBytes(sizeBytes);
  const sizes: Record<number, () => number> = {
    1: () => data.getUint8(offset),
    2: () => data.getUint16(offset, true) + 256,
    4: () => data.getUint32(offset, true),
    8: () => Number(data.getBigUint64(offset, true)),
  };
  const contentSize = sizes[sizeBytes]?.();
  offset += sizeBytes;
  if ((windowSize ?? contentSize ?? 0) > MAX_WINDOW_BYTES) {
    throw new Error('ETL frame exceeds the 64 MiB decoder window limit.');
  }
  if (contentSize !== undefined && !Number.isSafeInteger(contentSize)) {
    throw new Error('ETL frame declares an unsafe decoded size.');
  }
  const feedEnds: number[] = [];
  let blocks = 0;
  let last: boolean;
  do {
    requireBytes(3);
    const block = data.getUint8(offset) | (data.getUint16(offset + 1, true) << 8);
    offset += 3;
    last = (block & 1) !== 0;
    const type = (block >>> 1) & 3;
    const size = block >>> 3;
    if (type === 3 || size > MAX_BLOCK_BYTES) throw new Error('Invalid ETL Zstandard block header.');
    const stored = type === 1 ? 1 : size;
    requireBytes(stored);
    offset += stored;
    if (++blocks % BLOCKS_PER_FEED === 0 && !last) feedEnds.push(offset);
  } while (!last);
  const hasChecksum = (descriptor & 0x04) !== 0;
  requireBytes(hasChecksum ? 4 : 0);
  const end = offset + (hasChecksum ? 4 : 0);
  feedEnds.push(end);
  return {end, contentSize, checksum: hasChecksum ? data.getUint32(offset, true) : undefined, feedEnds};
}

export interface EtlDecodeMetrics {
  readonly decodedBytes: number;
  readonly frameCount: number;
  readonly checkedFrames: number;
}

/** Drain each bounded batch before feeding another set of compressed blocks. */
export async function streamEtlContainer(
  bytes: Uint8Array,
  write: (chunk: Uint8Array<ArrayBuffer>) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<EtlDecodeMetrics> {
  signal?.throwIfAborted();
  if (bytes.length > ETL_MAX_INPUT_BYTES) throw new Error('ETL exceeds the 128 MiB compressed recording limit.');
  if (bytes.length === 0) throw new Error('ETL recording is empty.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const identity = new Uint8Array(8);
  let identityBytes = 0;
  const {create64} = await xxhash();
  let decodedBytes = 0;
  let frameCount = 0;
  let checkedFrames = 0;
  let nextYield = performance.now() + 16;
  for (let start = 0; start < bytes.length;) {
    signal?.throwIfAborted();
    const frame = readFrame(view, start);
    const hash = frame.checksum === undefined ? undefined : create64();
    const before = decodedBytes;
    const batch = new Uint8Array(BLOCKS_PER_FEED * MAX_BLOCK_BYTES);
    let used = 0;
    const decoder = new Decompress(chunk => {
      if (chunk.byteLength > MAX_BLOCK_BYTES || used + chunk.byteLength > batch.byteLength) {
        throw new Error('Invalid ETL Zstandard decoded block size.');
      }
      const prefix = chunk.subarray(0, identity.length - identityBytes);
      identity.set(prefix, identityBytes);
      identityBytes += prefix.length;
      decodedBytes += chunk.byteLength;
      if (!Number.isSafeInteger(decodedBytes)) throw new Error('ETL decoded size exceeds safe file offsets.');
      hash?.update(chunk);
      batch.set(chunk, used);
      used += chunk.byteLength;
    });
    let offset = start;
    for (const end of frame.feedEnds) {
      signal?.throwIfAborted();
      try {
        decoder.push(bytes.subarray(offset, end), end === frame.end);
      } catch (error) {
        throw new Error(`ETL frame ${frameCount + 1} could not be decoded: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (used) await write(batch.subarray(0, used));
      used = 0;
      offset = end;
      if (signal && performance.now() >= nextYield) {
        await new Promise(resolve => setTimeout(resolve, 0));
        nextYield = performance.now() + 16;
      }
    }
    if (frame.contentSize !== undefined && decodedBytes - before !== frame.contentSize) {
      throw new Error(`ETL frame ${frameCount + 1} decoded to an unexpected byte count.`);
    }
    if (hash) {
      if (Number(hash.digest() & 0xffffffffn) !== frame.checksum) {
        throw new Error(`ETL frame ${frameCount + 1} failed its Zstandard content checksum.`);
      }
      checkedFrames++;
    }
    frameCount++;
    start = frame.end;
  }

  signal?.throwIfAborted();
  if (identityBytes < identity.length || !MLG_MAGIC.every((byte, index) => byte === identity[index])) {
    throw new Error('Unsupported ETL payload. Expected an MLVLG recording.');
  }
  const version = new DataView(identity.buffer).getUint16(6);
  if (version !== 2) throw new Error(`Unsupported ETL payload version ${version}. Expected MLVLG v2.`);
  return {decodedBytes, frameCount, checkedFrames};
}

export async function decodeEtlContainer(bytes: Uint8Array, signal?: AbortSignal) {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let retainedBytes = 0;
  const metrics = await streamEtlContainer(bytes, chunk => {
    retainedBytes += chunk.byteLength;
    if (retainedBytes > MAX_MEMORY_PAYLOAD_BYTES) {
      throw new Error('Large ETL import requires writable browser storage (OPFS). The in-memory fallback is limited to 32 MiB decoded.');
    }
    chunks.push(chunk.slice());
  }, signal);
  return {...metrics, chunks};
}
