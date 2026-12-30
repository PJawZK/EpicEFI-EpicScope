import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

const files = process.argv.slice(2);
if (files.length !== 3) throw Error('Usage: node scripts/audit/mlg-time-recovery.mjs <CHDL.mlg> <Oct25.mlg> <Nov01.mlg>');
const root = fileURLToPath(new URL('../../', import.meta.url));
const vite = await createServer({configFile: root + 'vite.config.ts', server: {middlewareMode: true, hmr: false}, appType: 'custom'});
const results = [];
try {
  const {parseMlg} = await vite.ssrLoadModule(root + 'core/parsers/mlg/mlg-parser.ts');
  const {getTimeQueryIndex} = await vite.ssrLoadModule(root + 'core/log-model/time-query-index.ts');
  const {aggregateNumericSamples} = await vite.ssrLoadModule(root + 'core/analysis/numeric-aggregation.ts');
  const {summarizeNumericRange} = await vite.ssrLoadModule(root + 'core/analysis/range-statistics.ts');
  const {discoverIdleCandidates} = await vite.ssrLoadModule(root + 'core/analysis/idle-regions.ts');
  const {interpolateNumericRangeAtTime} = await vite.ssrLoadModule(root + 'core/analysis/ve-evidence-map.ts');

  for (const [fileIndex, path] of files.entries()) {
    const name = ['CHDL', 'Oct25', 'Nov01'][fileIndex];
    const file = await fs.open(path, 'r');
    try {
      const {size} = await file.stat();
      const identity = {id: name, displayName: name + '.mlg', format: 'MLG', sizeBytes: size};
      async function load(activateTimeAuthority) {
        let reads = 0, bytesRead = 0;
        const log = await parseMlg({size, async read(offset, length) {
          const buffer = new Uint8Array(length);
          let filled = 0;
          while (filled < length) {
            const result = await file.read(buffer, filled, length - filled, offset + filled);
            assert(result.bytesRead > 0, 'Short read');
            filled += result.bytesRead;
          }
          reads++;
          bytesRead += length;
          return buffer;
        }}, identity, {activateTimeAuthority, incompleteTail: 'retain-complete-records'});
        const io = {reads, bytesRead};
        const rpmId = log.summary.channels.find(channel => channel.sourceName === 'RPM')?.id;
        assert(rpmId, 'Expected raw RPM channel');
        const rpm = await log.channelData.readChannelRange(rpmId, 0, log.recordIndex.offsets.length);
        return {log, rpm, io};
      }
      const header = await load(false), recorded = await load(true);
      assert.equal(recorded.log.timeResolution?.candidate?.source, 'recorded-time');
      assert.deepEqual(header.io, recorded.io);
      assert.deepEqual(header.rpm.values, recorded.rpm.values);
      assert.deepEqual(header.rpm.validity, recorded.rpm.validity);
      const fullLogRpm = aggregateNumericSamples(recorded.rpm);
      assert.deepEqual(fullLogRpm, aggregateNumericSamples(header.rpm));
      const timePlacedInvalidRpm = {
        header: summarizeNumericRange(header.rpm).invalidCount,
        recorded: summarizeNumericRange(recorded.rpm).invalidCount,
      };
      const windows = [[0, 10000], [14000, 15000], [500000, 510000]].map(([startMs, endMs]) => {
        function membership({rpm}) {
          const oracle = [];
          for (let i = 0; i < rpm.timeMs.length; i++) {
            if (rpm.validity[i] === 1 && rpm.timeMs[i] >= startMs && rpm.timeMs[i] <= endMs) oracle.push(i);
          }
          const indexed = [];
          for (const span of getTimeQueryIndex(rpm.timeMs).spans(startMs, endMs)) {
            for (let i = span.start; i < span.end; i++) if (rpm.validity[i] === 1) indexed.push(i);
          }
          assert.deepEqual(indexed, oracle);
          return oracle;
        }
        const oldIndices = membership(header), newIndices = membership(recorded);
        const selected = new Set(newIndices);
        return {startMs, endMs, headerCount: oldIndices.length, recordedCount: newIndices.length,
          commonCount: oldIndices.filter(i => selected.has(i)).length};
      });
      const temporal = ({rpm}) => {
        const idle = discoverIdleCandidates(rpm, {maximumRpm: 1200, minimumDurationMs: 8000, maximumGapMs: 250});
        let available = 0, unavailable = 0;
        for (let i = 0; i < rpm.timeMs.length; i++) {
          if (rpm.validity[i] !== 1 || !Number.isFinite(rpm.values[i])) continue;
          if (interpolateNumericRangeAtTime(rpm, rpm.timeMs[i] - 100, i) === undefined) unavailable++;
          else available++;
        }
        return {idleCandidateCount: idle.totalCount, generic100msRpmLookup: {available, unavailable}};
      };
      results.push({name, records: recorded.rpm.timeMs.length, importIoPerClock: recorded.io, fullLogRpm, timePlacedInvalidRpm, windows,
        header: temporal(header), recorded: temporal(recorded)});
    } finally {
      await file.close();
    }
  }
  process.stdout.write(JSON.stringify(results, null, 2) + '\n');
} finally {
  await vite.close();
}
