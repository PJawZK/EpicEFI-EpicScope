import xxhash from 'xxhash-wasm';

/** RFC 8878 single-segment frame containing raw blocks. */
export async function etlFrame(payload: Uint8Array, checksum = true): Promise<Uint8Array<ArrayBuffer>> {
  const blockBytes = 128 * 1024;
  const blocks = Math.max(1, Math.ceil(payload.length / blockBytes));
  const result = new Uint8Array(9 + blocks * 3 + payload.length + (checksum ? 4 : 0));
  const view = new DataView(result.buffer);
  view.setUint32(0, 0xfd2fb528, true);
  result[4] = checksum ? 0xa4 : 0xa0;
  view.setUint32(5, payload.length, true);
  let at = 9;
  for (let block = 0; block < blocks; block++) {
    const bytes = payload.subarray(block * blockBytes, (block + 1) * blockBytes);
    const header = (bytes.length << 3) | (block === blocks - 1 ? 1 : 0);
    result[at] = header & 255;
    view.setUint16(at + 1, header >>> 8, true);
    result.set(bytes, at + 3);
    at += 3 + bytes.length;
  }
  if (checksum) {
    const {h64Raw} = await xxhash();
    view.setUint32(at, Number(h64Raw(payload) & 0xffffffffn), true);
  }
  return result;
}
