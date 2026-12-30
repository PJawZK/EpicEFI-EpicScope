import type { LogMarker, ParserDiagnostic, SourceContinuityEvidence } from '../../log-model/log-types';
import { continuityEvidenceText, projectMlgContinuityDiagnostics } from './mlg-continuity';
import { annotateMlgSourceIntegrityDiagnostics } from './mlg-integrity';
import { BLOCK_HEADER_LENGTH, type MlgRecordIndex } from './mlg-records';
import { MLG_TIME_POLICY_VERSION, type MlgTimeCandidate } from './mlg-time-authority';

function offsetBound(offsets: Float64Array, offset: number): number {
  let lo = 0, hi = offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function projectMlgTimeDiagnostics(
  index: MlgRecordIndex,
  diagnostics: readonly ParserDiagnostic[],
  recordLength: number,
  clock: MlgTimeCandidate,
): readonly ParserDiagnostic[] {
  const provenance: ParserDiagnostic = {
    code: 'mlg-time-authority',
    severity: 'info',
    recoverable: true,
    timeAuthority: {
      source: clock.source,
      policyVersion: MLG_TIME_POLICY_VERSION,
      reason: clock.reason,
      trustedStartMs: clock.trustedStartMs,
      trustedEndMs: clock.trustedEndMs,
      ...(clock.field ? {fieldIndex: clock.field.index, unit: clock.field.units} : {}),
      ...(clock.originIndex === undefined ? {} : {originIndex: clock.originIndex}),
      ...(clock.originSeconds === undefined ? {} : {originSeconds: clock.originSeconds}),
    },
    message: clock.source === 'recorded-time'
      ? `Clock: validated recorded Time (${clock.field!.units}); origin at original record ${clock.originIndex} (${clock.originSeconds} s); trusted extent ${clock.trustedStartMs} to ${clock.trustedEndMs} ms.`
      : `Clock: whole-source header fallback (${clock.reason}); trusted extent ${clock.trustedStartMs} to ${clock.trustedEndMs} ms.`,
  };
  const header = {...index, timeMs: clock.headerTimeMs};
  const headerDiagnostics = annotateMlgSourceIntegrityDiagnostics(header, diagnostics, recordLength);
  if (clock.source === 'header-clock') {
    return [...projectMlgContinuityDiagnostics(header, headerDiagnostics, recordLength), provenance];
  }

  const original = Uint32Array.from(clock.timeEligible.keys()).filter(i => clock.timeEligible[i] === 1);
  const trusted: MlgRecordIndex = {
    offsets: Float64Array.from(original, i => index.offsets[i]!),
    timeMs: Float64Array.from(original, i => clock.timeMs[i]!),
    counters: Uint8Array.from(original, i => index.counters[i]!),
    crcValid: new Uint8Array(original.length).fill(1),
  };
  const active = projectMlgContinuityDiagnostics(trusted, [], recordLength).map(d => {
    const integrity = d.sourceIntegrity!;
    const evidence = integrity.evidence!;
    const mapped = {...evidence, fromRecordIndex: original[evidence.fromRecordIndex]!, toRecordIndex: original[evidence.toRecordIndex]!};
    return {...d, sourceIntegrity: {...integrity, evidence: mapped}, message: continuityEvidenceText(mapped)};
  });

  const moved = headerDiagnostics.map((d): ParserDiagnostic => {
    const kind = d.sourceIntegrity?.kind;
    if ((kind !== 'corrupt-record' && kind !== 'recovered-retry') || d.offset === undefined) return d;
    const recordOffset = d.offset - recordLength - BLOCK_HEADER_LENGTH;
    const excluded = offsetBound(index.offsets, recordOffset);
    const insertion = offsetBound(trusted.offsets, recordOffset);
    const from = original[Math.max(0, insertion - 1)]!;
    const to = original[Math.min(original.length - 1, insertion)]!;
    const a = clock.timeMs[from]!, b = clock.timeMs[to]!;
    const evidence: SourceContinuityEvidence = {
      classification: 'crc-exclusion', timeAnchor: 'trusted-neighbors', fromRecordIndex: from, toRecordIndex: to,
      fromTimeMs: a, toTimeMs: b, fromOffset: index.offsets[from]!, toOffset: index.offsets[to]!,
      deltaMs: b - a, durationMs: Math.abs(b - a), cadenceSampleCount: 0, relatedCrcRecords: [excluded],
    };
    return {
      ...d, timeMs: b, sourceIntegrity: {kind, breaksContinuity: kind === 'corrupt-record', evidence},
      message: `${d.message} Display anchor uses trusted recorded-Time neighbors. ${continuityEvidenceText(evidence)}`,
    };
  });

  const inactive = projectMlgContinuityDiagnostics(header, [], recordLength).map(d => ({
    code: `mlg-inactive-header-${d.code === 'mlg-source-time-regression' ? 'regression' : 'spacing'}`,
    severity: 'info' as const,
    recoverable: true,
    ...(d.offset === undefined ? {} : {offset: d.offset}),
    message: `Inactive header-clock observation. ${d.message}`,
  }));
  return [...moved, ...active, ...inactive, provenance];
}

/** Marker blocks carry a header tick but no recorded Time payload. Preserve
 * the header reading and place the visible anchor at a trusted neighbor. */
export function projectMlgTimeMarkers(markers: readonly LogMarker[], index: MlgRecordIndex, clock: MlgTimeCandidate): readonly LogMarker[] {
  if (clock.source !== 'recorded-time' || !markers.length) return markers;
  const original = Uint32Array.from(clock.timeEligible.keys()).filter(i => clock.timeEligible[i] === 1);
  const offsets = Float64Array.from(original, i => index.offsets[i]!);
  return markers.map(marker => {
    if (marker.sourceOffset === undefined) return marker;
    const position = offsetBound(offsets, marker.sourceOffset);
    const sample = original[Math.min(position, original.length - 1)]!;
    return {...marker, headerTimeMs: marker.timeMs, timeMs: clock.timeMs[sample]!, timeAnchor: 'trusted-neighbors'};
  });
}
