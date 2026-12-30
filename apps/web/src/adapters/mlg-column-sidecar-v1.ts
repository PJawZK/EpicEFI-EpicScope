import { sliceTimeAxis } from '../../../../core/log-model/time-query-index';
import type {
  NumericChannelBatchResult,
  NumericChannelDataSource,
  NumericChannelEnvelopeBlocks,
  NumericChannelRange,
  NumericChannelStatistics,
} from '../../../../core/log-model/log-types';
import type { MlgFieldDescriptor } from '../../../../core/parsers/mlg/mlg-format';
import type { MlgRecordIndex } from '../../../../core/parsers/mlg/mlg-records';
import type {
  MlgColumnSidecarBuildResult,
  MlgColumnSidecarManifest,
  MlgColumnSidecarStripeManifest,
  MlgCapturedPriorityColumn,
} from '../workers/mlg-worker-protocol';

const SIDECAR_ROOT = 'epicscope-mlg-sidecars-v1';
const NATIVE_ROOT = 'epicscope-mlg-native-columns-v1';
const MANIFEST_FILE = 'manifest.json';
const TARGET_STRIPE_BYTES = 64;
const DATA_FILE = 'columns.bin';
const NATIVE_INDEX_FILE = 'native-columns.json';
const NATIVE_FILE_PREFIX = 'native-column-';
const BLOCK_HEADER_LENGTH = 4;

interface MlgNativeColumnIndex {
  readonly schemaVersion: 1;
  readonly logKey: string;
  readonly sampleCount: number;
  readonly fieldIndices: readonly number[];
}

function nativeColumnFileName(fieldIndex: number): string {
  return `${NATIVE_FILE_PREFIX}${fieldIndex}.bin`;
}

interface OpfsWritable {
  write(data: Uint8Array | Blob | string): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

interface OpfsSyncAccessHandle {
  write(data: BufferSource, options?: { readonly at?: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

interface OpfsFileHandle {
  getFile(): Promise<File>;
  createWritable(options?: { readonly keepExistingData?: boolean }): Promise<OpfsWritable>;
  createSyncAccessHandle?: () => Promise<OpfsSyncAccessHandle>;
}

interface OpfsDirectoryHandle {
  getDirectoryHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsDirectoryHandle>;
  getFileHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string, options?: { readonly recursive?: boolean }): Promise<void>;
}

interface OpfsStorageLike {
  estimate(): Promise<StorageEstimate>;
  getDirectory?: () => Promise<OpfsDirectoryHandle>;
}

export interface MlgColumnSidecarBatch {
  readonly bytes: Uint8Array;
  readonly firstOffset: number;
  readonly firstIndex: number;
  readonly lastIndex: number;
}

export interface MlgColumnSidecarBuilder {
  append(batch: MlgColumnSidecarBatch): Promise<void>;
  finish(): Promise<MlgColumnSidecarBuildResult>;
  abort(): Promise<void>;
}

interface PlannedField {
  readonly fieldIndex: number;
  readonly recordOffset: number;
  readonly stripeIndex: number;
  readonly stripeOffset: number;
  readonly field: MlgFieldDescriptor;
}

export interface MlgColumnStripePlan {
  readonly stripes: readonly MlgColumnSidecarStripeManifest[];
  readonly fields: readonly PlannedField[];
  readonly fieldPayloadBytes: number;
}

function now(): number {
  return globalThis.performance?.now() ?? Date.now();
}

function storageManager(): OpfsStorageLike | undefined {
  return globalThis.navigator?.storage as unknown as OpfsStorageLike | undefined;
}

function sidecarStorageKey(logKey: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < logKey.length; index += 1) {
    hash ^= logKey.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `log-${hash.toString(16).padStart(8, '0')}`;
}

export function planMlgColumnStripes(
  fields: readonly MlgFieldDescriptor[],
  targetStripeBytes = TARGET_STRIPE_BYTES,
): MlgColumnStripePlan {
  if (!Number.isSafeInteger(targetStripeBytes) || targetStripeBytes <= 0) {
    throw new RangeError(`Invalid MLG sidecar stripe width: ${targetStripeBytes}`);
  }

  const stripes: MlgColumnSidecarStripeManifest[] = [];
  const plannedFields: PlannedField[] = [];
  let recordOffset = 0;
  let stripeStartByte = 0;
  let stripeWidth = 0;
  let stripeFirstField = 0;

  const finishStripe = (lastFieldIndexExclusive: number): void => {
    if (stripeWidth <= 0) return;
    const index = stripes.length;
    stripes.push({
      index,
      startByte: stripeStartByte,
      widthBytes: stripeWidth,
      firstFieldIndex: stripeFirstField,
      lastFieldIndexExclusive,
      storageOffset: 0,
    });
    stripeStartByte += stripeWidth;
    stripeWidth = 0;
    stripeFirstField = lastFieldIndexExclusive;
  };

  for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
    const field = fields[fieldIndex];
    if (!field) continue;
    if (stripeWidth > 0 && stripeWidth + field.widthBytes > targetStripeBytes) {
      finishStripe(fieldIndex);
    }
    plannedFields.push({
      fieldIndex,
      recordOffset,
      stripeIndex: stripes.length,
      stripeOffset: stripeWidth,
      field,
    });
    stripeWidth += field.widthBytes;
    recordOffset += field.widthBytes;
  }
  finishStripe(fields.length);

  return {
    stripes,
    fields: plannedFields,
    fieldPayloadBytes: recordOffset,
  };
}

async function openLogDirectory(
  logKey: string,
  create: boolean,
): Promise<OpfsDirectoryHandle | undefined> {
  const storage = storageManager();
  if (!storage?.getDirectory) return undefined;
  const root = await storage.getDirectory();
  const sidecars = await root.getDirectoryHandle(SIDECAR_ROOT, { create });
  return sidecars.getDirectoryHandle(sidecarStorageKey(logKey), { create });
}

async function openNativeLogDirectory(
  logKey: string,
  create: boolean,
): Promise<OpfsDirectoryHandle | undefined> {
  const storage = storageManager();
  if (!storage?.getDirectory) return undefined;
  const root = await storage.getDirectory();
  const nativeColumns = await root.getDirectoryHandle(NATIVE_ROOT, { create });
  return nativeColumns.getDirectoryHandle(sidecarStorageKey(logKey), { create });
}

async function resetLogDirectory(logKey: string): Promise<OpfsDirectoryHandle | undefined> {
  const storage = storageManager();
  if (!storage?.getDirectory) return undefined;
  const root = await storage.getDirectory();
  const sidecars = await root.getDirectoryHandle(SIDECAR_ROOT, { create: true });
  try {
    await sidecars.removeEntry(sidecarStorageKey(logKey), { recursive: true });
  } catch {
    // Missing or incomplete prior sidecar storage needs no cleanup.
  }
  return sidecars.getDirectoryHandle(sidecarStorageKey(logKey), { create: true });
}

async function readStoredManifest(logKey: string): Promise<MlgColumnSidecarManifest | undefined> {
  try {
    const directory = await openLogDirectory(logKey, false);
    if (!directory) return undefined;
    const file = await (await directory.getFileHandle(MANIFEST_FILE)).getFile();
    const manifest = JSON.parse(await file.text()) as MlgColumnSidecarManifest;
    return manifest.logKey === logKey ? manifest : undefined;
  } catch {
    return undefined;
  }
}

async function readNativeColumnIndex(
  logKey: string,
  sampleCount: number,
): Promise<MlgNativeColumnIndex | undefined> {
  try {
    const directory = await openNativeLogDirectory(logKey, false);
    if (!directory) return undefined;
    const file = await (await directory.getFileHandle(NATIVE_INDEX_FILE)).getFile();
    const index = JSON.parse(await file.text()) as MlgNativeColumnIndex;
    return index.schemaVersion === 1
      && index.logKey === logKey
      && index.sampleCount === sampleCount
      ? index
      : undefined;
  } catch {
    return undefined;
  }
}

async function removeManifest(directory: OpfsDirectoryHandle): Promise<void> {
  try {
    await directory.removeEntry(MANIFEST_FILE);
  } catch {
    // Missing manifests are expected for a new/incomplete sidecar.
  }
}

export async function createMlgColumnSidecarBuilder(
  logKey: string,
  fields: readonly MlgFieldDescriptor[],
  recordIndex: MlgRecordIndex,
  recordLength: number,
): Promise<MlgColumnSidecarBuilder | undefined> {
  const storage = storageManager();
  if (!storage?.getDirectory) return undefined;

  const plan = planMlgColumnStripes(fields);
  if (plan.fieldPayloadBytes <= 0 || recordIndex.offsets.length === 0) return undefined;
  if (plan.fieldPayloadBytes > recordLength) return undefined;

  const estimatedBytes = plan.fieldPayloadBytes * recordIndex.offsets.length;

  let directory: OpfsDirectoryHandle;
  try {
    const opened = await resetLogDirectory(logKey);
    if (!opened) return undefined;
    directory = opened;
  } catch {
    return undefined;
  }

  try {
    const estimate = await storage.estimate();
    if (
      estimate.quota !== undefined
      && estimate.usage !== undefined
      && estimatedBytes > Math.max(0, estimate.quota - estimate.usage) * 0.95
    ) {
      return undefined;
    }
  } catch {
    // Quota estimates are advisory only.
  }

  let openedAccess: OpfsSyncAccessHandle | undefined;
  try {
    const dataFileHandle = await directory.getFileHandle(DATA_FILE, { create: true });
    if (!dataFileHandle.createSyncAccessHandle) return undefined;
    openedAccess = await dataFileHandle.createSyncAccessHandle();
    openedAccess.truncate(estimatedBytes);
  } catch {
    // A failed truncate can still leave an open handle and an incomplete file.
    try { openedAccess?.close(); } catch { /* The storage context may already be gone. */ }
    try { await directory.removeEntry(DATA_FILE); } catch { /* Missing or locked. */ }
    return undefined;
  }
  const access = openedAccess;

  const laidOutStripes = plan.stripes.map((stripe, index) => {
    let storageOffset = 0;
    for (let prior = 0; prior < index; prior += 1) {
      const previous = plan.stripes[prior];
      if (previous) storageOffset += previous.widthBytes * recordIndex.offsets.length;
    }
    return { ...stripe, storageOffset };
  });

  const buildStarted = now();
  let transposeMs = 0;
  let writeMs = 0;
  let bytesWritten = 0;
  let completedSamples = 0;
  let aborted = false;
  let closed = false;

  const closeAccess = (): void => {
    if (closed) return;
    closed = true;
    access.close();
  };

  const abort = async (): Promise<void> => {
    if (aborted) return;
    aborted = true;
    try { closeAccess(); } catch { /* Still attempt to remove incomplete storage. */ }
    await removeManifest(directory);
    try {
      await directory.removeEntry(DATA_FILE);
    } catch {
      // Missing partial data file is already equivalent to an aborted sidecar.
    }
  };

  return {
    append: async (batch) => {
      if (aborted) return;
      const sampleCount = batch.lastIndex - batch.firstIndex + 1;
      if (sampleCount <= 0) return;

      const transposeStarted = now();
      const outputs = laidOutStripes.map(
        (stripe) => new Uint8Array(sampleCount * stripe.widthBytes),
      );
      for (let index = batch.firstIndex; index <= batch.lastIndex; index += 1) {
        const absoluteOffset = recordIndex.offsets[index];
        if (absoluteOffset === undefined) {
          throw new RangeError(`Missing MLG record offset for sidecar sample ${index}.`);
        }
        const relativeRecordOffset = absoluteOffset - batch.firstOffset;
        const outputSampleIndex = index - batch.firstIndex;
        for (const stripe of laidOutStripes) {
          const sourceStart = relativeRecordOffset + BLOCK_HEADER_LENGTH + stripe.startByte;
          const sourceEnd = sourceStart + stripe.widthBytes;
          const outputStart = outputSampleIndex * stripe.widthBytes;
          outputs[stripe.index]!.set(batch.bytes.subarray(sourceStart, sourceEnd), outputStart);
        }
      }
      transposeMs += now() - transposeStarted;

      const writeStarted = now();
      for (let index = 0; index < outputs.length; index += 1) {
        const stripe = laidOutStripes[index];
        const output = outputs[index];
        if (!stripe || !output) continue;
        const at = stripe.storageOffset + batch.firstIndex * stripe.widthBytes;
        const written = access.write(output, { at });
        if (written !== output.byteLength) {
          // Chromium can expose a negative native file error as an unsigned count.
          const result = written > 0x7fffffff && written <= 0xffffffff ? written | 0 : written;
          throw new RangeError(
            `MLG sidecar stripe ${stripe.index} write returned ${result} (raw ${written}); expected ${output.byteLength} bytes.`,
          );
        }
      }
      writeMs += now() - writeStarted;
      bytesWritten += outputs.reduce((sum, output) => sum + output.byteLength, 0);
      completedSamples += sampleCount;
    },
    finish: async () => {
      if (aborted) throw new Error('MLG sidecar build was aborted.');
      if (completedSamples !== recordIndex.offsets.length) {
        await abort();
        throw new Error(
          `MLG sidecar expected ${recordIndex.offsets.length} samples, wrote ${completedSamples}.`,
        );
      }
      access.flush();
      closeAccess();

      const manifest: MlgColumnSidecarManifest = {
        schemaVersion: 2,
        logKey,
        storageKey: sidecarStorageKey(logKey),
        dataFileName: DATA_FILE,
        sampleCount: recordIndex.offsets.length,
        fieldCount: fields.length,
        recordLength,
        fieldPayloadBytes: plan.fieldPayloadBytes,
        targetStripeBytes: TARGET_STRIPE_BYTES,
        totalBytes: bytesWritten,
        stripes: laidOutStripes,
        createdAt: Date.now(),
      };
      const stream = await (await directory.getFileHandle(MANIFEST_FILE, { create: true }))
        .createWritable({ keepExistingData: false });
      await stream.write(JSON.stringify(manifest));
      await stream.close();

      return {
        manifest,
        performance: {
          totalMs: now() - buildStarted,
          transposeMs,
          writeMs,
          bytesWritten,
        },
      };
    },
    abort,
  };
}

function decodeRawValue(view: DataView, offset: number, field: MlgFieldDescriptor): number {
  switch (field.type) {
    case 0:
    case 10:
      return view.getUint8(offset);
    case 1:
      return view.getInt8(offset);
    case 2:
    case 11:
      return view.getUint16(offset, false);
    case 3:
      return view.getInt16(offset, false);
    case 4:
    case 12:
      return view.getUint32(offset, false);
    case 5:
      return view.getInt32(offset, false);
    case 6:
      return Number(view.getBigInt64(offset, false));
    case 7:
      return view.getFloat32(offset, false);
  }
}

function displayValue(rawValue: number, field: MlgFieldDescriptor): number {
  return field.kind === 'bitfield'
    ? rawValue
    : (rawValue + field.transform) * field.scale;
}

function buildRange(
  recordIndex: MlgRecordIndex,
  startSampleIndex: number,
  sampleCount: number,
  values: Float64Array,
  fullStatistics?: NumericChannelStatistics,
  fullEnvelopeBlocks?: NumericChannelEnvelopeBlocks,
): NumericChannelRange {
  const end = startSampleIndex + sampleCount;
  const isFullRange = startSampleIndex === 0 && sampleCount === recordIndex.timeMs.length;
  return {
    startSampleIndex,
    timeMs: isFullRange
      ? recordIndex.timeMs
      : sliceTimeAxis(recordIndex.timeMs, startSampleIndex, end),
    values,
    validity: startSampleIndex === 0 && sampleCount === recordIndex.crcValid.length
      ? recordIndex.crcValid
      : recordIndex.crcValid.slice(startSampleIndex, end),
    ...(isFullRange && fullStatistics ? { fullStatistics } : {}),
    ...(isFullRange && fullEnvelopeBlocks ? { fullEnvelopeBlocks } : {}),
  };
}

export class MlgColumnSidecarDataSource implements NumericChannelDataSource {
  readonly sampleCount: number;
  readonly managesPersistentColumns = true;
  readonly preferredBatchWindowMs?: number;
  readonly requiresExplicitBatchSelection?: boolean;

  private readonly plan: MlgColumnStripePlan;
  private readonly fieldByChannelId = new Map<string, PlannedField>();
  private dataFile: File | undefined;
  private dataFilePromise: Promise<File> | undefined;
  private manifest: MlgColumnSidecarManifest | undefined;
  private readonly existingManifestPromise: Promise<void>;
  private readonly nativeIndexPromise: Promise<void>;
  private readonly nativeFieldIndices = new Set<number>();
  private nativeWritePromise: Promise<void> = Promise.resolve();
  private prioritizedChannelIds = new Set<string>();
  private readonly capturedPriorityColumns = new Map<string, {
    readonly values: Float64Array;
    readonly statistics: NumericChannelStatistics;
    readonly envelopeBlocks: NumericChannelEnvelopeBlocks;
  }>();
  private priorityReadyPromise: Promise<void> | undefined;
  private resolvePriorityReady: (() => void) | undefined;

  public constructor(
    private readonly source: NumericChannelDataSource,
    private readonly logKey: string,
    private readonly fields: readonly MlgFieldDescriptor[],
    private readonly recordIndex: MlgRecordIndex,
  ) {
    this.sampleCount = source.sampleCount;
    if (source.preferredBatchWindowMs !== undefined) {
      this.preferredBatchWindowMs = source.preferredBatchWindowMs;
    }
    if (source.requiresExplicitBatchSelection !== undefined) {
      this.requiresExplicitBatchSelection = source.requiresExplicitBatchSelection;
    }
    this.plan = planMlgColumnStripes(fields);
    this.plan.fields.forEach((field) => {
      this.fieldByChannelId.set(`mlg:${field.fieldIndex}`, field);
    });
    this.existingManifestPromise = readStoredManifest(logKey).then((manifest) => {
      if (manifest) this.activate(manifest);
    });
    this.nativeIndexPromise = readNativeColumnIndex(logKey, this.sampleCount).then((index) => {
      if (!index) return;
      for (const fieldIndex of index.fieldIndices) {
        if (Number.isSafeInteger(fieldIndex) && fieldIndex >= 0 && fieldIndex < this.fields.length) {
          this.nativeFieldIndices.add(fieldIndex);
        }
      }
    });
  }

  public seedCapturedPriorityColumns(columns: readonly MlgCapturedPriorityColumn[]): void {
    for (const column of columns) {
      if (column.values.length === this.sampleCount && this.fieldByChannelId.has(column.channelId)) {
        this.capturedPriorityColumns.set(column.channelId, {
          values: column.values,
          statistics: column.statistics,
          envelopeBlocks: column.envelopeBlocks,
        });
      }
    }
  }

  public activate(manifest: MlgColumnSidecarManifest): boolean {
    if (
      manifest.schemaVersion !== 2
      || manifest.logKey !== this.logKey
      || manifest.sampleCount !== this.sampleCount
      || manifest.fieldCount !== this.fields.length
      || manifest.fieldPayloadBytes !== this.plan.fieldPayloadBytes
      || manifest.stripes.length !== this.plan.stripes.length
    ) {
      return false;
    }
    for (let index = 0; index < manifest.stripes.length; index += 1) {
      const actual = manifest.stripes[index];
      const expected = this.plan.stripes[index];
      if (
        !actual
        || !expected
        || actual.index !== expected.index
        || actual.startByte !== expected.startByte
        || actual.widthBytes !== expected.widthBytes
        || actual.firstFieldIndex !== expected.firstFieldIndex
        || actual.lastFieldIndexExclusive !== expected.lastFieldIndexExclusive
        || actual.storageOffset < 0
      ) {
        return false;
      }
    }
    this.manifest = manifest;
    this.dataFile = undefined;
    this.dataFilePromise = undefined;
    this.releasePrioritizedChannels();
    void this.sidecarDataFile(manifest).catch(() => undefined);
    return true;
  }

  public prioritizeChannelsUntilReady(channelIds: readonly string[]): void {
    this.prioritizedChannelIds = new Set(
      channelIds.filter((channelId) => this.fieldByChannelId.has(channelId)),
    );
    if (this.manifest || this.prioritizedChannelIds.size === 0) {
      this.releasePrioritizedChannels();
      return;
    }
    if (!this.priorityReadyPromise) {
      this.priorityReadyPromise = new Promise<void>((resolve) => {
        this.resolvePriorityReady = resolve;
      });
    }
  }

  public releasePrioritizedChannels(): void {
    this.resolvePriorityReady?.();
    this.resolvePriorityReady = undefined;
    this.priorityReadyPromise = undefined;
    this.prioritizedChannelIds.clear();
  }

  private async waitForPrioritizedChannels(channelIds: readonly string[]): Promise<void> {
    const wait = this.priorityReadyPromise;
    if (!wait || this.manifest || channelIds.length === 0) return;
    if (!channelIds.every((channelId) => this.prioritizedChannelIds.has(channelId))) return;
    await wait;
  }

  private async ensureManifest(): Promise<MlgColumnSidecarManifest | undefined> {
    await this.existingManifestPromise;
    return this.manifest;
  }

  private async sidecarDataFile(manifest: MlgColumnSidecarManifest): Promise<File> {
    if (this.dataFile) return this.dataFile;
    if (this.dataFilePromise) return this.dataFilePromise;
    const opening = (async () => {
      const directory = await openLogDirectory(this.logKey, false);
      if (!directory) throw new Error('MLG sidecar OPFS directory is unavailable.');
      const file = await (await directory.getFileHandle(manifest.dataFileName)).getFile();
      this.dataFile = file;
      return file;
    })();
    this.dataFilePromise = opening;
    try {
      return await opening;
    } catch (error) {
      if (this.dataFilePromise === opening) this.dataFilePromise = undefined;
      throw error;
    }
  }

  private async readNativeColumn(
    field: PlannedField,
  ): Promise<{
    readonly values: Float64Array;
    readonly fileOpenMs: number;
    readonly blobReadMs: number;
    readonly decodeMs: number;
  } | undefined> {
    await this.nativeIndexPromise;
    if (!this.nativeFieldIndices.has(field.fieldIndex)) return undefined;
    try {
      const fileStarted = now();
      const directory = await openNativeLogDirectory(this.logKey, false);
      if (!directory) return undefined;
      const file = await (await directory.getFileHandle(nativeColumnFileName(field.fieldIndex))).getFile();
      const fileOpenMs = now() - fileStarted;
      const expectedBytes = this.sampleCount * field.field.widthBytes;
      if (file.size !== expectedBytes) {
        this.nativeFieldIndices.delete(field.fieldIndex);
        return undefined;
      }
      const readStarted = now();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const blobReadMs = now() - readStarted;
      if (bytes.byteLength !== expectedBytes) {
        this.nativeFieldIndices.delete(field.fieldIndex);
        return undefined;
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const values = new Float64Array(this.sampleCount);
      const decodeStarted = now();
      for (let sample = 0; sample < this.sampleCount; sample += 1) {
        values[sample] = displayValue(
          decodeRawValue(view, sample * field.field.widthBytes, field.field),
          field.field,
        );
      }
      return { values, fileOpenMs, blobReadMs, decodeMs: now() - decodeStarted };
    } catch {
      this.nativeFieldIndices.delete(field.fieldIndex);
      return undefined;
    }
  }

  private queueNativeColumnPersist(field: PlannedField, bytes: Uint8Array): void {
    if (this.nativeFieldIndices.has(field.fieldIndex)) return;
    this.nativeWritePromise = this.nativeWritePromise.then(async () => {
      await this.nativeIndexPromise;
      if (this.nativeFieldIndices.has(field.fieldIndex)) return;
      const directory = await openNativeLogDirectory(this.logKey, true);
      if (!directory) return;
      const stream = await (await directory.getFileHandle(nativeColumnFileName(field.fieldIndex), { create: true }))
        .createWritable({ keepExistingData: false });
      await stream.write(bytes);
      await stream.close();
      this.nativeFieldIndices.add(field.fieldIndex);
      const indexStream = await (await directory.getFileHandle(NATIVE_INDEX_FILE, { create: true }))
        .createWritable({ keepExistingData: false });
      const index: MlgNativeColumnIndex = {
        schemaVersion: 1,
        logKey: this.logKey,
        sampleCount: this.sampleCount,
        fieldIndices: [...this.nativeFieldIndices].sort((a, b) => a - b),
      };
      await indexStream.write(JSON.stringify(index));
      await indexStream.close();
    }).catch(() => undefined);
  }

  private async readFromSidecar(
    channelIds: readonly string[],
    startSampleIndex: number,
    sampleCount: number,
  ): Promise<NumericChannelBatchResult | undefined> {
    const captured = channelIds.map((channelId) => this.capturedPriorityColumns.get(channelId));
    if (captured.every((column) => column !== undefined)) {
      const rangeStarted = now();
      const ranges = new Map<string, NumericChannelRange>();
      const isFullRange = startSampleIndex === 0 && sampleCount === this.sampleCount;
      const endSampleIndex = startSampleIndex + sampleCount;
      for (let index = 0; index < channelIds.length; index += 1) {
        const column = captured[index]!;
        ranges.set(
          channelIds[index]!,
          buildRange(
            this.recordIndex,
            startSampleIndex,
            sampleCount,
            isFullRange
              ? column.values
              : column.values.slice(startSampleIndex, endSampleIndex),
            isFullRange ? column.statistics : undefined,
            isFullRange ? column.envelopeBlocks : undefined,
          ),
        );
      }
      return {
        ranges,
        performance: {
          channelCount: channelIds.length,
          cacheHitChannelIds: [...channelIds],
          physicalReadCount: 0,
          physicalBytesRead: 0,
          physicalReadMs: 0,
          sidecarRangeBuildMs: now() - rangeStarted,
          sidecarReadPath: 'captured',
        },
      };
    }
    const manifestStarted = now();
    await this.waitForPrioritizedChannels(channelIds);
    const manifest = await this.ensureManifest();
    const sidecarManifestMs = now() - manifestStarted;
    if (!manifest) return undefined;

    const planned = channelIds.map((channelId) => this.fieldByChannelId.get(channelId));
    if (planned.some((field) => field === undefined)) return undefined;

    if (startSampleIndex === 0 && sampleCount === this.sampleCount) {
      await this.nativeIndexPromise;
      const nativePlanned = planned as PlannedField[];
      if (nativePlanned.length > 0 && nativePlanned.every((field) => this.nativeFieldIndices.has(field.fieldIndex))) {
        const ranges = new Map<string, NumericChannelRange>();
        let sidecarFileOpenAggregateMs = 0;
        let sidecarBlobReadAggregateMs = 0;
        let sidecarDecodeAggregateMs = 0;
        let nativeComplete = true;
        for (const field of nativePlanned) {
          const native = await this.readNativeColumn(field);
          if (!native) {
            nativeComplete = false;
            break;
          }
          sidecarFileOpenAggregateMs += native.fileOpenMs;
          sidecarBlobReadAggregateMs += native.blobReadMs;
          sidecarDecodeAggregateMs += native.decodeMs;
          ranges.set(`mlg:${field.fieldIndex}`, buildRange(this.recordIndex, 0, this.sampleCount, native.values));
        }
        if (nativeComplete && ranges.size === channelIds.length) {
          return {
            ranges,
            performance: {
              channelCount: channelIds.length,
              cacheHitChannelIds: [...channelIds],
              physicalReadCount: 0,
              physicalBytesRead: 0,
              physicalReadMs: 0,
              sidecarManifestMs,
              sidecarFileOpenAggregateMs,
              sidecarBlobReadAggregateMs,
              sidecarDecodeAggregateMs,
              sidecarRangeBuildMs: 0,
              sidecarReadPath: 'native',
            },
          };
        }
      }
    }

    try {
      const byStripe = new Map<number, {
        stripe: MlgColumnSidecarStripeManifest;
        fields: PlannedField[];
      }>();
      for (const field of planned as PlannedField[]) {
        const stripe = manifest.stripes[field.stripeIndex];
        if (!stripe) return undefined;
        const group = byStripe.get(stripe.index);
        if (group) group.fields.push(field);
        else byStripe.set(stripe.index, { stripe, fields: [field] });
      }

      const valuesByChannel = new Map<string, Float64Array>();
      let sidecarFileOpenAggregateMs = 0;
      let sidecarBlobReadAggregateMs = 0;
      let sidecarDecodeAggregateMs = 0;
      await Promise.all([...byStripe.values()].map(async ({ stripe, fields }) => {
        const fileStarted = now();
        const file = await this.sidecarDataFile(manifest);
        sidecarFileOpenAggregateMs += now() - fileStarted;
        const byteStart = stripe.storageOffset + startSampleIndex * stripe.widthBytes;
        const byteLength = sampleCount * stripe.widthBytes;
        const readStarted = now();
        const bytes = new Uint8Array(await file.slice(byteStart, byteStart + byteLength).arrayBuffer());
        sidecarBlobReadAggregateMs += now() - readStarted;
        if (bytes.byteLength !== byteLength) {
          throw new RangeError(
            `MLG sidecar stripe ${stripe.index} returned ${bytes.byteLength} bytes, expected ${byteLength}.`,
          );
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const decodeStarted = now();
        for (const field of fields) {
          const values = new Float64Array(sampleCount);
          const persistNative = startSampleIndex === 0
            && sampleCount === this.sampleCount
            && !this.nativeFieldIndices.has(field.fieldIndex);
          const nativeBytes = persistNative
            ? new Uint8Array(sampleCount * field.field.widthBytes)
            : undefined;
          for (let sample = 0; sample < sampleCount; sample += 1) {
            const offset = sample * stripe.widthBytes + field.stripeOffset;
            values[sample] = displayValue(
              decodeRawValue(view, offset, field.field),
              field.field,
            );
            if (nativeBytes) {
              nativeBytes.set(
                bytes.subarray(offset, offset + field.field.widthBytes),
                sample * field.field.widthBytes,
              );
            }
          }
          if (nativeBytes) this.queueNativeColumnPersist(field, nativeBytes);
          valuesByChannel.set(`mlg:${field.fieldIndex}`, values);
        }
        sidecarDecodeAggregateMs += now() - decodeStarted;
      }));

      const rangeBuildStarted = now();
      const ranges = new Map<string, NumericChannelRange>();
      for (const channelId of channelIds) {
        const values = valuesByChannel.get(channelId);
        if (!values) return undefined;
        ranges.set(channelId, buildRange(this.recordIndex, startSampleIndex, sampleCount, values));
      }
      const sidecarRangeBuildMs = now() - rangeBuildStarted;
      return {
        ranges,
        performance: {
          channelCount: channelIds.length,
          cacheHitChannelIds: [...channelIds],
          physicalReadCount: 0,
          physicalBytesRead: 0,
          physicalReadMs: 0,
          sidecarManifestMs,
          sidecarFileOpenAggregateMs,
          sidecarBlobReadAggregateMs,
          sidecarDecodeAggregateMs,
          sidecarRangeBuildMs,
          sidecarReadPath: 'striped',
        },
      };
    } catch {
      this.manifest = undefined;
      this.dataFile = undefined;
      return undefined;
    }
  }

  public sampleRangeForTime(
    startMs: number,
    endMs: number,
  ): { readonly startSampleIndex: number; readonly sampleCount: number } {
    return this.source.sampleRangeForTime?.(startMs, endMs)
      ?? { startSampleIndex: 0, sampleCount: this.sampleCount };
  }

  public hasCachedChannelRange(
    channelId: string,
    startSampleIndex: number,
    sampleCount: number,
  ): boolean {
    if (this.manifest && this.fieldByChannelId.has(channelId)) return true;
    return this.source.hasCachedChannelRange?.(channelId, startSampleIndex, sampleCount) ?? false;
  }

  public async readChannelRange(
    channelId: string,
    startSampleIndex: number,
    sampleCount: number,
  ): Promise<NumericChannelRange> {
    const sidecar = await this.readFromSidecar([channelId], startSampleIndex, sampleCount);
    const range = sidecar?.ranges.get(channelId);
    return range ?? this.source.readChannelRange(channelId, startSampleIndex, sampleCount);
  }

  public async readChannelsRange(
    channelIds: readonly string[],
    startSampleIndex: number,
    sampleCount: number,
  ): Promise<NumericChannelBatchResult> {
    const sidecar = await this.readFromSidecar(channelIds, startSampleIndex, sampleCount);
    if (sidecar) return sidecar;
    if (this.source.readChannelsRange) {
      return this.source.readChannelsRange(channelIds, startSampleIndex, sampleCount);
    }
    return {
      ranges: new Map(await Promise.all(channelIds.map(async (channelId) => [
        channelId,
        await this.source.readChannelRange(channelId, startSampleIndex, sampleCount),
      ] as const))),
      performance: {
        channelCount: channelIds.length,
        cacheHitChannelIds: [],
        physicalReadCount: 0,
        physicalBytesRead: 0,
        physicalReadMs: 0,
      },
    };
  }
}
