import type {LogSourceIdentity} from '../../../../core/log-model/log-types';
import { parseMlg, type ParsedMlgLog } from '../../../../core/parsers/mlg/mlg-parser';
import { BlobByteSource, type BlobByteSourceStats } from './blob-byte-source';
import { createPersistentColumnCacheDataSource } from './persistent-channel-cache';

export interface ImportedMlgFile extends ParsedMlgLog {
  readonly sourceStats: BlobByteSourceStats;
  readonly importTotalMs: number;
}

export async function importMlgFile(file: File, sourceIdentity?: LogSourceIdentity): Promise<ImportedMlgFile> {
  const now = (): number => globalThis.performance?.now() ?? Date.now();
  const started = now();
  const source = new BlobByteSource(file);
  const parsed = await parseMlg(source, sourceIdentity ?? {
    id: `file:${file.name}:${file.size}:${file.lastModified}`,
    displayName: file.name,
    format: 'MLG',
    sizeBytes: file.size,
  }, { incompleteTail: 'retain-complete-records', activateTimeAuthority: true });
  return {
    ...parsed,
    channelData: createPersistentColumnCacheDataSource(
      parsed.channelData,
      parsed.summary.source.id,
      parsed.recordIndex.timeMs,
      parsed.recordIndex.crcValid,
    ),
    sourceStats: source.stats(),
    importTotalMs: now() - started,
  };
}
