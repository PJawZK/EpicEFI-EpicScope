import { Decompress } from 'fzstd';
import xxhash from 'xxhash-wasm';
import { MLG_MAGIC } from '../mlg/mlg-format';

export const ETL_MAX_INPUT_BYTES = 128 * 1024 * 1024;
const MAX_PAYLOAD_BYTES = 512 * 1024 * 1024;
const MAX_WINDOW_BYTES = 64 * 1024 * 1024;
const ZSTD_MAGIC = 0xfd2fb528;
const MAX_BLOCK_BYTES = 128 * 1024;

interface Frame {
  readonly end: number;
  readonly contentSize: number | undefined;
  readonly checksum: number | undefined;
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
  if (contentSize !== undefined && contentSize > MAX_PAYLOAD_BYTES) {
    throw new Error('ETL frame exceeds the 512 MiB decoded recording limit.');
  }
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
  } while (!last);
  const hasChecksum = (descriptor & 0x04) !== 0;
  requireBytes(hasChecksum ? 4 : 0);
  return {end: offset + (hasChecksum ? 4 : 0), contentSize, checksum: hasChecksum ? data.getUint32(offset, true) : undefined};
}

export interface DecodedEtlContainer {
  readonly chunks: Uint8Array<ArrayBuffer>[];
  readonly decodedBytes: number;
  readonly frameCount: number;
  readonly checkedFrames: number;
}

export async function decodeEtlContainer(
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<DecodedEtlContainer> {
  signal?.throwIfAborted();
  if (bytes.length > ETL_MAX_INPUT_BYTES) throw new Error('ETL exceeds the 128 MiB compressed recording limit.');
  if (bytes.length === 0) throw new Error('ETL recording is empty.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  const {create64} = await xxhash();
  let decodedBytes = 0;
  let frameCount = 0;
  let checkedFrames = 0;
  for (let start = 0; start < bytes.length;) {
    signal?.throwIfAborted();
    const frame = readFrame(view, start);
    if (frame.contentSize !== undefined && decodedBytes + frame.contentSize > MAX_PAYLOAD_BYTES) {
      throw new Error('ETL exceeds the 512 MiB decoded recording limit.');
    }
    const hash = frame.checksum === undefined ? undefined : create64();
    const before = decodedBytes;
    const decoder = new Decompress(chunk => {
      if (!chunk.byteLength) return;
      decodedBytes += chunk.byteLength;
      if (decodedBytes > MAX_PAYLOAD_BYTES) throw new Error('ETL exceeds the 512 MiB decoded recording limit.');
      hash?.update(chunk);
      chunks.push(Uint8Array.from(chunk));
    });
    try {
      const feedSize = 1024 * 1024;
      for (let offset = start; offset < frame.end; offset += feedSize) {
        signal?.throwIfAborted();
        const end = Math.min(offset + feedSize, frame.end);
        decoder.push(bytes.subarray(offset, end), end === frame.end);
        // Fallback decoding yields between input blocks so replacement can abort.
        if (signal && end < frame.end) await new Promise(resolve => setTimeout(resolve, 0));
      }
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      throw new Error(`ETL frame ${frameCount + 1} could not be decoded: ${error instanceof Error ? error.message : String(error)}`);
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

  const identity = new Uint8Array(8);
  let length = 0;
  for (const chunk of chunks) {
    const prefix = chunk.subarray(0, identity.length - length);
    identity.set(prefix, length);
    length += prefix.length;
    if (length === identity.length) break;
  }
  if (length < identity.length || !MLG_MAGIC.every((byte, index) => byte === identity[index])) {
    throw new Error('Unsupported ETL payload. Expected an MLVLG recording.');
  }
  const version = new DataView(identity.buffer).getUint16(6);
  if (version !== 2) throw new Error(`Unsupported ETL payload version ${version}. Expected MLVLG v2.`);
  return {chunks, decodedBytes, frameCount, checkedFrames};
}
