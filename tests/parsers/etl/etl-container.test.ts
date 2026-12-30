import {describe, expect, it} from 'vitest';
import {decodeEtlContainer, streamEtlContainer} from '../../../core/parsers/etl/etl-container';
import {completeRecordingImport, prepareRecordingFile} from '../../../apps/web/src/adapters/recording-file-input';
import {importMlgFile} from '../../../apps/web/src/adapters/mlg-file-import';
import {recordedTimeMlg} from '../../fixtures/recorded-time-mlg';
import {etlFrame} from '../../fixtures/etl';

describe('EpicTuner ETL', () => {
  it('decodes checksummed concatenated frames and validates the inner version', async () => {
    const payload = recordedTimeMlg(4, i => i / 2);
    const first = await etlFrame(payload.subarray(0, 3));
    const second = await etlFrame(payload.subarray(3), false);
    const bytes = new Uint8Array(first.length + second.length);
    bytes.set(first);
    bytes.set(second, first.length);
    const result = await decodeEtlContainer(bytes);
    expect(result).toMatchObject({decodedBytes:payload.length, frameCount:2, checkedFrames:1});
    expect(new Uint8Array(await new Blob(result.chunks).arrayBuffer())).toEqual(payload);
  });

  it('backpressures multi-batch decoding and observes cancellation between writes', async () => {
    const payload = new Uint8Array(21 * 128 * 1024);
    payload.set(recordedTimeMlg(4, i => i));
    for (let i = 256; i < payload.length; i++) payload[i] = i >>> 8;
    const frame = await etlFrame(payload);
    const batches: Uint8Array<ArrayBuffer>[] = [];
    const metrics = await streamEtlContainer(frame, async bytes => {
      await Promise.resolve();
      batches.push(bytes.slice());
    });
    expect(batches.map(batch => batch.length)).toEqual([16 * 128 * 1024, 5 * 128 * 1024]);
    const decoded = new Uint8Array(await new Blob(batches).arrayBuffer());
    expect(decoded.length === payload.length && decoded.every((byte, i) => byte === payload[i])).toBe(true);
    expect(metrics).toMatchObject({decodedBytes:payload.length, checkedFrames:1});
    const controller = new AbortController();
    let writes = 0;
    await expect(streamEtlContainer(frame, () => {
      writes++;
      controller.abort();
    }, controller.signal)).rejects.toMatchObject({name:'AbortError'});
    expect(writes).toBe(1);
  });

  it('rejects truncated frames, a bad checksum, foreign containers and unsupported payload versions', async () => {
    const payload = recordedTimeMlg(4, i => i / 2);
    const bytes = await etlFrame(payload);
    await expect(decodeEtlContainer(bytes.subarray(0, -1))).rejects.toThrow('Incomplete ETL');
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    await expect(decodeEtlContainer(bytes)).rejects.toThrow('content checksum');
    await expect(decodeEtlContainer(payload)).rejects.toThrow('Unsupported ETL container');
    payload[7] = 3;
    await expect(decodeEtlContainer(await etlFrame(payload))).rejects.toThrow('payload version 3');
    await expect(decodeEtlContainer(await etlFrame(new Uint8Array(16)))).rejects.toThrow('Unsupported ETL payload');
  });

  it('bounds allocations before decoding and rejects dictionary-dependent frames', async () => {
    const frame = await etlFrame(recordedTimeMlg(2, i => i));
    new DataView(frame.buffer).setUint32(5, 65 * 1024 * 1024, true);
    await expect(decodeEtlContainer(frame)).rejects.toThrow('decoder window limit');
    frame[4] = frame[4]! | 1;
    frame[5] = 1;
    await expect(decodeEtlContainer(frame)).rejects.toThrow('external Zstandard dictionaries');
  });

  it('keeps the original ETL identity, records CRC exclusions and uses recorded Time', async () => {
    const payload = recordedTimeMlg(5, i => i * 0.125, {invalid: i => i === 2, incompleteTail:true});
    const bytes = await etlFrame(payload);
    const file = new File([bytes], 'synthetic.ETL');
    const signal = new AbortController().signal;
    const input = await prepareRecordingFile(file, signal);
    const again = await prepareRecordingFile(new File([bytes], 'renamed.etl'), signal);
    expect(input.identity).toMatchObject({displayName:file.name, format:'ETL', sizeBytes:bytes.length});
    expect(input.identity?.id).toBe(again.identity?.id);
    const parsed = completeRecordingImport(await importMlgFile(input.file, input.identity), input);
    expect(parsed.summary.timeRange).toMatchObject({startMs:0, endMs:500, durationMs:500});
    expect(parsed.summary.diagnostics.map(d => d.code)).toEqual(expect.arrayContaining(['etl-container', 'mlg-crc-mismatch', 'mlg-incomplete-tail', 'mlg-time-authority']));
    expect([...(await parsed.channelData.readChannelRange('mlg:0', 0, 5)).validity]).toEqual([1,1,0,1,1]);
  });

  it('requires an admitted recorded clock and honors source cancellation', async () => {
    const file = new File([await etlFrame(recordedTimeMlg(4, () => 10))], 'constant-clock.etl');
    const controller = new AbortController();
    const input = await prepareRecordingFile(file, controller.signal);
    const parsed = await importMlgFile(input.file, input.identity);
    expect(() => completeRecordingImport(parsed, input)).toThrow('validated recorded Time');
    controller.abort();
    await expect(prepareRecordingFile(file, controller.signal)).rejects.toMatchObject({name:'AbortError'});
  });
});
