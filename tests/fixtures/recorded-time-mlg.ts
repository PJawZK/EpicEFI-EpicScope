import { createScalarHeaderFixture } from '../logs/mlg-fixture-builder';

export function recordedTimeMlg(
  count: number,
  recordedSeconds: (index: number) => number,
  options: { readonly incompleteTail?: boolean; readonly invalid?: (index: number) => boolean } = {},
): Uint8Array {
  const header = createScalarHeaderFixture({version: 2, type: 7, name: 'Time', units: 's'});
  const stride = 9;
  const bytes = new Uint8Array(header.length + count * stride + (options.incompleteTail ? 4 : 0));
  const view = new DataView(bytes.buffer);
  bytes.set(header);
  for (let i = 0; i < count; i++) {
    const at = header.length + i * stride;
    bytes.set([0, i & 255, (i >> 8) & 255, i & 255], at);
    view.setFloat32(at + 4, recordedSeconds(i));
    bytes[at + 8] = (bytes[at + 4]! + bytes[at + 5]! + bytes[at + 6]! + bytes[at + 7]!
      + (options.invalid?.(i) ? 1 : 0)) & 255;
  }
  if (options.incompleteTail) bytes.set([0, count & 255, (count >> 8) & 255, count & 255], header.length + count * stride);
  return bytes;
}
