import { decodeEtlContainer, ETL_MAX_INPUT_BYTES } from '../../../../core/parsers/etl/etl-container';

export interface EtlFilePayload {
  readonly file: File;
  readonly sha256: string;
  readonly decodedBytes: number;
  readonly frameCount: number;
  readonly checkedFrames: number;
  readonly preparationMs: number;
}

export async function expandEtlFile(source: File, signal?: AbortSignal): Promise<EtlFilePayload> {
  const started = performance.now();
  signal?.throwIfAborted();
  if (source.size > ETL_MAX_INPUT_BYTES) throw new Error('ETL exceeds the 128 MiB compressed recording limit.');
  const bytes = await source.arrayBuffer();
  signal?.throwIfAborted();
  const { chunks, ...metrics } = await decodeEtlContainer(new Uint8Array(bytes), signal);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  signal?.throwIfAborted();
  const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return {
    ...metrics, sha256, preparationMs: performance.now() - started,
    file: new File(chunks, source.name, {lastModified: source.lastModified}),
  };
}

export type EtlWorkerResult =
  | { readonly type: 'expanded'; readonly result: EtlFilePayload }
  | { readonly type: 'invalid'; readonly message: string };
