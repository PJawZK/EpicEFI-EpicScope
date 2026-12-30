import { decodeMlgRawValue, displayMlgValue } from './mlg-channel-data';
import type { MlgFieldDescriptor } from './mlg-format';
import { BLOCK_HEADER_LENGTH, type MlgRecordScanOptions } from './mlg-records';

/** Capture only the uniquely identified raw Time field during record framing. */
export function createMlgTimeCapture(fields: readonly MlgFieldDescriptor[]): { options: MlgRecordScanOptions; finish(count: number): Float64Array | undefined } {
  const matches = fields.filter(field => field.name === 'Time');
  const field = matches.length === 1 && matches[0]?.kind === 'scalar' ? matches[0] : undefined;
  let values = new Float64Array();
  if (!field) return { options: {}, finish: () => undefined };
  let fieldOffset = 0;
  for (const entry of fields) {
    if (entry === field) break;
    fieldOffset += entry.widthBytes;
  }
  const store = (view: DataView, payload: number, index: number) => {
    if (index >= values.length) {
      const expanded = new Float64Array(Math.max(index + 1, values.length * 2, 4096));
      expanded.set(values);
      values = expanded;
    }
    const position = payload + fieldOffset;
    if (field.type === 6) {
      const raw = view.getBigInt64(position, false);
      if (raw > BigInt(Number.MAX_SAFE_INTEGER) || raw < BigInt(Number.MIN_SAFE_INTEGER)) {
        values[index] = NaN;
        return;
      }
    }
    values[index] = displayMlgValue(decodeMlgRawValue(view, position, field), field);
  };
  const options: MlgRecordScanOptions = {
    onFixedRecordChunk(bytes, first, count, blockLength) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (let i = 0; i < count; i++) store(view, i * blockLength + BLOCK_HEADER_LENGTH, first + i);
    },
    onGeneralRecord: store,
  };
  // If fixed-stride probing backs out, the general scanner overwrites every
  // complete source index. The final count excludes any tentative/partial slots.
  return { options, finish: (count: number) => values.slice(0, count) };
}
