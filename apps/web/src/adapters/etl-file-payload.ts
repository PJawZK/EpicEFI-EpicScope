import { expandEtlToStorage } from './etl-storage';
import { decodeEtlContainer, ETL_MAX_INPUT_BYTES } from '../../../../core/parsers/etl/etl-container';

export interface EtlFilePayload {
  readonly file: File;
  readonly sha256: string;
  readonly decodedBytes: number;
  readonly frameCount: number;
  readonly checkedFrames: number;
  readonly preparationMs: number;
  readonly storage: 'built' | 'reused' | 'memory';
}

export async function expandEtlFile(source: File, signal?: AbortSignal): Promise<EtlFilePayload> {
  const started = performance.now();
  signal?.throwIfAborted();
  if (source.size > ETL_MAX_INPUT_BYTES) throw new Error('ETL exceeds the 128 MiB compressed recording limit.');
  const bytes = await source.arrayBuffer();
  signal?.throwIfAborted();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  signal?.throwIfAborted();
  const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const input = new Uint8Array(bytes);
  const stored = await expandEtlToStorage(input, sha256, signal);
  if (stored) {
    return {file:stored.file, sha256, decodedBytes:stored.decodedBytes, frameCount:stored.frameCount,
      checkedFrames:stored.checkedFrames, storage:stored.storage, preparationMs:performance.now() - started};
  }
  const { chunks, ...metrics } = await decodeEtlContainer(input, signal);
  return {
    ...metrics, sha256, storage:'memory', preparationMs: performance.now() - started,
    file: new File(chunks, source.name, {lastModified: source.lastModified}),
  };
}

export type EtlWorkerResult =
  | { readonly type: 'expanded'; readonly result: EtlFilePayload }
  | { readonly type: 'invalid'; readonly message: string };
