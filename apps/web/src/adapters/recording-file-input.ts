import type { ImportedLogSummary, LogSourceIdentity, ParserDiagnostic } from '../../../../core/log-model/log-types';
import { expandEtlFile, type EtlFilePayload, type EtlWorkerResult } from './etl-file-payload';

export function isEtlFile(file: File): boolean {
  return /\.etl$/i.test(file.name);
}

interface PreparedEtlMetadata {
  readonly diagnostic: ParserDiagnostic;
  readonly preparationMs: number;
}

export interface PreparedRecordingFile {
  readonly file: File;
  readonly identity?: LogSourceIdentity;
  readonly etl?: PreparedEtlMetadata;
}

class InvalidEtlError extends Error {}

function expandInWorker(file: File, signal: AbortSignal): Promise<EtlFilePayload> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('../workers/etl-expand.worker.ts', import.meta.url), {type: 'module'});
    const dispose = (): void => {
      signal.removeEventListener('abort', abort);
      worker.terminate();
    };
    const abort = (): void => {
      worker.postMessage({type:'cancel'});
    };
    worker.onmessage = ({data}: MessageEvent<EtlWorkerResult>) => {
      dispose();
      if (signal.aborted) reject(signal.reason);
      else if (data.type === 'expanded') resolve(data.result);
      else reject(new InvalidEtlError(data.message));
    };
    worker.onerror = event => {
      event.preventDefault();
      dispose();
      reject(new Error(event.message || 'ETL expansion worker unavailable.'));
    };
    worker.onmessageerror = () => {
      dispose();
      reject(new Error('ETL expansion worker returned an unreadable response.'));
    };
    signal.addEventListener('abort', abort, {once: true});
    try {
      worker.postMessage({type:'expand', file});
    } catch (error) {
      dispose();
      reject(error);
    }
  });
}

export async function prepareRecordingFile(
  file: File,
  signal: AbortSignal,
  identity?: LogSourceIdentity,
): Promise<PreparedRecordingFile> {
  signal.throwIfAborted();
  if (!isEtlFile(file)) return {file, ...(identity ? {identity} : {})};
  let payload: EtlFilePayload;
  if (typeof Worker === 'undefined') {
    payload = await expandEtlFile(file, signal);
  } else {
    try {
      payload = await expandInWorker(file, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof InvalidEtlError) throw error;
      payload = await expandEtlFile(file, signal);
    }
  }
  signal.throwIfAborted();
  const checksummed = payload.checkedFrames === payload.frameCount;
  return {
    file: payload.file,
    identity: {
      id: identity?.id ?? `etl:zstd-mlgv2:v1:${payload.sha256}`,
      displayName: file.name,
      format: 'ETL',
      sizeBytes: file.size,
    },
    etl: {
      preparationMs: payload.preparationMs,
      diagnostic: {
        code: 'etl-container',
        severity: checksummed ? 'info' : 'warning',
        recoverable: true,
        message: `EpicTuner ETL · Zstandard / MLVLG v2 · ${file.size} compressed bytes, ${payload.decodedBytes} decoded bytes · ${payload.checkedFrames} of ${payload.frameCount} frame content checksums verified · decoded storage ${payload.storage}. Firmware and tune association unavailable from the container.`,
      },
    },
  };
}

export function completeRecordingImport<T extends {readonly summary: ImportedLogSummary}>(
  parsed: T,
  input: PreparedRecordingFile,
): T {
  if (!input.etl) return parsed;
  if (!parsed.summary.diagnostics.some(d => d.timeAuthority?.source === 'recorded-time')) {
    throw new Error('Unsupported ETL clock. A validated recorded Time channel is required.');
  }
  return {...parsed, summary: {...parsed.summary, diagnostics: [input.etl.diagnostic, ...parsed.summary.diagnostics]}};
}
