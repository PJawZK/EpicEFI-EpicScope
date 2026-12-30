import type { ImportedLogSummary, ParserDiagnostic } from '../../log-model/log-types';
import { registerTimeGeometry } from '../../log-model/time-query-index';
import { MlgFormatError } from './mlg-errors';
import { projectMlgTimeDiagnostics, projectMlgTimeMarkers } from './mlg-time-diagnostics';
import type { MlgRecordIndex } from './mlg-records';
import type { MlgTimeResolution } from './mlg-time-authority';

export function finalizeMlgTime(
  index: MlgRecordIndex,
  summary: ImportedLogSummary,
  diagnostics: readonly ParserDiagnostic[],
  recordLength: number,
  resolution: MlgTimeResolution,
): { recordIndex: MlgRecordIndex; summary: ImportedLogSummary } {
  if (resolution.status !== 'candidate') {
    throw new MlgFormatError('no-trusted-time', 'The recording has no trusted observation time after CRC validation.');
  }
  const clock = resolution.candidate;
  const projected = projectMlgTimeDiagnostics(index, diagnostics, recordLength, clock);
  const recorded = clock.source === 'recorded-time';
  const timeMs = recorded
    ? Float64Array.from(clock.timeMs, (value, i) => clock.timeEligible[i] === 1 ? value : NaN)
    : index.timeMs;
  if (recorded) {
    const recovered = new Uint8Array(timeMs.length);
    for (const diagnostic of projected) {
      if (diagnostic.sourceIntegrity?.kind !== 'recovered-retry') continue;
      for (const i of diagnostic.sourceIntegrity.evidence?.relatedCrcRecords ?? []) recovered[i] = 1;
    }
    registerTimeGeometry(timeMs, clock.timeEligible, recovered);
  }

  return {
    recordIndex: recorded ? { ...index, timeMs } : index,
    summary: {
      ...summary,
      source: recorded ? { ...summary.source, timePolicyFingerprint: clock.fingerprint } : summary.source,
      timeRange: {
        startMs: clock.trustedStartMs,
        endMs: clock.trustedEndMs,
        durationMs: clock.trustedEndMs - clock.trustedStartMs,
      },
      diagnostics: projected,
      markers: projectMlgTimeMarkers(summary.markers, index, clock),
    },
  };
}
