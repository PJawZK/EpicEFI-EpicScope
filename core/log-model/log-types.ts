export type LogValidity = 'valid' | 'missing' | 'invalid';

export const NUMERIC_SAMPLE_QUALITY = {
  valid: 0,
  invalid: 1,
  stale: 2,
  unavailable: 3,
  lost: 4,
} as const;

export type NumericSampleQualityCode = typeof NUMERIC_SAMPLE_QUALITY[keyof typeof NUMERIC_SAMPLE_QUALITY];

export function numericSampleQualityIsValid(code: number): boolean {
  return code === NUMERIC_SAMPLE_QUALITY.valid;
}

export function numericSampleQualityToValidity(code: number): 0 | 1 {
  return numericSampleQualityIsValid(code) ? 1 : 0;
}

export type ParserDiagnosticSeverity = 'info' | 'warning' | 'error';

export type SourceIntegrityKind =
  | 'recovered-retry'
  | 'corrupt-record'
  | 'timestamp-gap'
  | 'cadence-observation'
  | 'delivery-loss'
  | 'channel-unavailable';

export interface SourceContinuityEvidence {
  readonly classification: 'clock-regression' | 'cadence-outlier' | 'channel-unavailable' | 'crc-exclusion';
  readonly fromRecordIndex: number;
  readonly toRecordIndex: number;
  readonly fromTimeMs: number;
  readonly toTimeMs: number;
  readonly durationMs: number;
  readonly deltaMs: number;
  readonly fromOffset?: number;
  readonly toOffset?: number;
  readonly cadenceBeforeMs?: number;
  readonly cadenceSampleCount: number;
  readonly relatedCrcRecords: readonly number[];
  readonly interiorRecords?: number;
  readonly channelId?: string;
  readonly channelName?: string;
  readonly sampleCount?: number;
  /** Display-only line-interruption bounds; not a measured unavailable duration. */
  readonly traceStartMs?: number;
  readonly traceEndMs?: number;
  readonly timeAnchor?: 'trusted-neighbors';
}

export interface SourceIntegrityDiagnosticMetadata {
  readonly kind: SourceIntegrityKind;
  readonly breaksContinuity: boolean;
  readonly evidence?: SourceContinuityEvidence;
}

export interface TimeAuthorityProvenance {
  readonly source: 'recorded-time' | 'header-clock';
  readonly policyVersion: number;
  readonly reason: string;
  readonly trustedStartMs: number;
  readonly trustedEndMs: number;
  readonly fieldIndex?: number;
  readonly unit?: string;
  readonly originIndex?: number;
  readonly originSeconds?: number;
}

export interface ParserDiagnostic {
  readonly code: string;
  readonly severity: ParserDiagnosticSeverity;
  readonly message: string;
  readonly recoverable: boolean;
  readonly offset?: number;
  /** Physical EOF loss at a known block boundary; never represents an indexed sample. */
  readonly incompleteTail?: {
    readonly kind: 'block-header' | 'logger-record' | 'marker';
    readonly actualBytes: number;
    readonly expectedBytes: number;
    readonly missingBytes: number;
  };
  /** Source-relative timestamp when a parser diagnostic maps to one concrete source event. */
  readonly timeMs?: number;
  /** Optional source-integrity semantics used by presentation without re-parsing diagnostic text. */
  readonly sourceIntegrity?: SourceIntegrityDiagnosticMetadata;
  readonly timeAuthority?: TimeAuthorityProvenance;
}

export function isFileRecordingFormat(format: string | undefined): format is 'MLG' | 'ETL' {
  return format === 'MLG' || format === 'ETL';
}

export interface LogSourceIdentity {
  readonly id: string;
  readonly displayName: string;
  readonly format: string;
  readonly sizeBytes: number;
  readonly timePolicyFingerprint?: string;
}

export type ChannelValueType = 'integer' | 'number' | 'bitfield';

export interface ChannelDefinition {
  readonly id: string;
  readonly sourceName: string;
  readonly displayName: string;
  readonly valueType: ChannelValueType;
  readonly unit?: string;
  readonly category?: string;
  readonly precision?: number;
}

export interface NumericChannelStatistics {
  readonly validCount: number;
  readonly invalidCount: number;
  readonly min: number | undefined;
  readonly max: number | undefined;
  readonly mean: number | undefined;
  readonly standardDeviation: number | undefined;
}

export interface NumericChannelEnvelopeBlocks {
  readonly blockSize: number;
  readonly validCount: Uint16Array;
  readonly invalidCount: Uint16Array;
  readonly first: Float64Array;
  readonly firstTimeMs: Float64Array;
  readonly min: Float64Array;
  readonly minTimeMs: Float64Array;
  readonly max: Float64Array;
  readonly maxTimeMs: Float64Array;
  readonly last: Float64Array;
  readonly lastTimeMs: Float64Array;
}

export interface NumericChannelRange {
  readonly startSampleIndex: number;
  /** Immutable after publication; replace the array for a new timestamp generation. */
  readonly timeMs: Float64Array;
  readonly values: Float64Array;
  /** Compatibility projection: 1 = usable valid sample, 0 = non-valid sample. */
  readonly validity: Uint8Array;
  /** Optional richer per-sample quality. Values use NUMERIC_SAMPLE_QUALITY. */
  readonly quality?: Uint8Array;
  /** Optional full-range statistics computed while source samples were already being decoded. */
  readonly fullStatistics?: NumericChannelStatistics;
  /** Optional exact fixed-block envelope summaries for acceleration before CRC validity is refreshed. */
  readonly fullEnvelopeBlocks?: NumericChannelEnvelopeBlocks;
}

export interface NumericChannelBatchPerformance {
  readonly channelCount: number;
  readonly cacheHitChannelIds: readonly string[];
  readonly physicalReadCount: number;
  readonly physicalBytesRead: number;
  readonly physicalReadMs: number;
  readonly persistentLookupMs?: number;
  readonly persistentRangeBuildMs?: number;
  readonly delegatedSourceMs?: number;
  readonly sidecarManifestMs?: number;
  readonly sidecarFileOpenAggregateMs?: number;
  readonly sidecarBlobReadAggregateMs?: number;
  readonly sidecarDecodeAggregateMs?: number;
  readonly sidecarRangeBuildMs?: number;
  readonly sidecarReadPath?: 'captured' | 'native' | 'striped';
}

export interface NumericChannelBatchResult {
  readonly ranges: ReadonlyMap<string, NumericChannelRange>;
  readonly performance: NumericChannelBatchPerformance;
}

export interface NumericChannelDataSource {
  readonly sampleCount: number;
  readonly preferredBatchWindowMs?: number;
  readonly requiresExplicitBatchSelection?: boolean;
  readonly managesPersistentColumns?: boolean;
  /** Contiguous original-index fetch cover, optionally including neighboring
   * context. Nonmonotonic covers can contain records outside the requested time
   * window: consumers must apply exact time membership without renumbering. */
  sampleRangeForTime?(
    startMs: number,
    endMs: number,
  ): { readonly startSampleIndex: number; readonly sampleCount: number };
  hasCachedChannelRange?(
    channelId: string,
    startSampleIndex: number,
    sampleCount: number,
  ): boolean;
  readChannelRange(
    channelId: string,
    startSampleIndex: number,
    sampleCount: number,
  ): Promise<NumericChannelRange>;
  readChannelsRange?(
    channelIds: readonly string[],
    startSampleIndex: number,
    sampleCount: number,
  ): Promise<NumericChannelBatchResult>;
}

export interface LogMarker {
  readonly timeMs: number;
  readonly label: string;
  readonly sourceOffset?: number;
  readonly headerTimeMs?: number;
  readonly timeAnchor?: 'trusted-neighbors';
}

export interface LogTimeRange {
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
}

export interface ImportedLogSummary {
  readonly source: LogSourceIdentity;
  readonly channels: readonly ChannelDefinition[];
  readonly diagnostics: readonly ParserDiagnostic[];
  readonly markers: readonly LogMarker[];
  readonly timeRange?: LogTimeRange;
}
