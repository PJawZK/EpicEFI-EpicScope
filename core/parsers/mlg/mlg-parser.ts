import { finalizeMlgTime } from './mlg-time-finalization';
import { createMlgTimeCapture } from './mlg-time-capture';
import { resolveMlgTimeCandidate, type MlgTimeResolution } from './mlg-time-authority';
import { projectMlgContinuityDiagnostics } from './mlg-continuity';
import { getTimeQueryIndex } from '../../log-model/time-query-index';
import type {
  ImportedLogSummary,
  LogSourceIdentity,
  LogTimeRange,
  NumericChannelDataSource,
} from '../../log-model/log-types';
import type { RandomAccessByteSource } from '../byte-source';
import { MlgNumericChannelDataSource } from './mlg-channel-data';
import type { MlgFieldDescriptor, MlgHeader } from './mlg-format';
import { parseMlgHeader } from './mlg-header';
import { annotateMlgSourceIntegrityDiagnostics } from './mlg-integrity';
import { ETL_MAX_INDEXED_BLOCKS, scanMlgRecords, type MlgRecordIndex } from './mlg-records';

export interface MlgParsePerformance {
  readonly scanMode: 'fixed' | 'general';
  readonly headerMs: number;
  readonly headerReadMs: number;
  readonly headerCpuMs: number;
  readonly recordScanMs: number;
  readonly recordReadMs: number;
  readonly recordCpuMs: number;
  readonly checksumBytes: number;
  readonly checksumCpuMs: number;
  readonly checksumBenchmarkMs: number;
  readonly diagnosticCpuMs: number;
  readonly indexCpuMs: number;
  readonly finalizeMs: number;
  readonly totalMs: number;
}

export interface ParsedMlgLog {
  readonly summary: ImportedLogSummary;
  readonly header: MlgHeader;
  readonly fields: readonly MlgFieldDescriptor[];
  readonly recordIndex: MlgRecordIndex;
  readonly channelData: NumericChannelDataSource;
  readonly performance: MlgParsePerformance;
  readonly timeResolution?: MlgTimeResolution;
}

function buildTimeRange(timeMs: Float64Array): LogTimeRange | undefined {
  if (timeMs.length === 0) {
    return undefined;
  }
  const index = getTimeQueryIndex(timeMs);
  if (!Number.isFinite(index.min)) return undefined;
  const startMs = index.min, endMs = index.max;
  return {
    startMs,
    endMs,
    durationMs: Math.max(0, endMs - startMs),
  };
}

export async function parseMlg(
  source: RandomAccessByteSource,
  sourceIdentity: LogSourceIdentity,
  options: { readonly incompleteTail?: 'reject' | 'retain-complete-records'; readonly prepareTimeAuthority?: boolean; readonly activateTimeAuthority?: boolean } = {},
): Promise<ParsedMlgLog> {
  const now = (): number => globalThis.performance?.now() ?? Date.now();
  const totalStart = now();
  const headerPhysicalReadStart = source.performanceSnapshot?.().physicalReadMs ?? 0;
  const headerStart = now();
  const headerResult = await parseMlgHeader(source);
  const headerMs = now() - headerStart;
  const headerPhysicalReadEnd = source.performanceSnapshot?.().physicalReadMs ?? headerPhysicalReadStart;
  const headerReadMs = Math.max(0, headerPhysicalReadEnd - headerPhysicalReadStart);
  const headerCpuMs = Math.max(0, headerMs - headerReadMs);

  const capture = (options.prepareTimeAuthority || options.activateTimeAuthority) ? createMlgTimeCapture(headerResult.fields) : undefined;
  const scanStart = now();
  const scanResult = await scanMlgRecords(source, headerResult.header, {...capture?.options, incompleteTail: options.incompleteTail ?? 'reject',
    ...(sourceIdentity.format === 'ETL' ? {maxIndexedBlocks:ETL_MAX_INDEXED_BLOCKS} : {})});
  const recordScanMs = now() - scanStart;

  const finalizeStart = now();
  const timeResolution = capture && resolveMlgTimeCandidate({
    sourceId: sourceIdentity.id, validationRevision: 1, crcValidated: true,
    index: scanResult.records, fields: headerResult.fields,
    recordedValues: capture.finish(scanResult.records.offsets.length),
  });
  const timeRange = buildTimeRange(scanResult.records.timeMs);
  const baseSummary: ImportedLogSummary = {
    source: sourceIdentity,
    channels: headerResult.channels,
    diagnostics: scanResult.diagnostics,
    markers: scanResult.markers,
    ...(timeRange ? { timeRange } : {}),
  };
  const {recordIndex, summary} = options.activateTimeAuthority && timeResolution
    ? finalizeMlgTime(scanResult.records, baseSummary, scanResult.diagnostics, headerResult.header.recordLength, timeResolution)
    : {
      recordIndex: scanResult.records,
      summary: {...baseSummary, diagnostics: projectMlgContinuityDiagnostics(
        scanResult.records,
        annotateMlgSourceIntegrityDiagnostics(scanResult.records, scanResult.diagnostics, headerResult.header.recordLength),
        headerResult.header.recordLength,
      )},
    };
  const channelData = new MlgNumericChannelDataSource(source, headerResult.fields, recordIndex);
  const finalizeMs = now() - finalizeStart;

  return {
    summary,
    header: headerResult.header,
    fields: headerResult.fields,
    recordIndex,
    channelData,
    ...(timeResolution && { timeResolution }),
    performance: {
      scanMode: scanResult.performance.scanMode,
      headerMs,
      headerReadMs,
      headerCpuMs,
      recordScanMs,
      recordReadMs: scanResult.performance.sourceReadMs,
      recordCpuMs: Math.max(0, recordScanMs - scanResult.performance.sourceReadMs),
      checksumBytes: scanResult.performance.checksumBytes,
      checksumCpuMs: scanResult.performance.checksumCpuMs,
      checksumBenchmarkMs: scanResult.performance.checksumBenchmarkMs,
      diagnosticCpuMs: scanResult.performance.diagnosticCpuMs,
      indexCpuMs: scanResult.performance.indexCpuMs,
      finalizeMs,
      totalMs: now() - totalStart,
    },
  };
}
