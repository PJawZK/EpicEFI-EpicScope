# EpicTuner ETL integration and validation

## Integration baseline

Production main is based on `23685d7a414dd38140cb28fa189d666d09ba4b6a`. It includes Idle Analyzer and the accepted recovery commit `10f5360`. The diff from recovery contains only handoff documentation. The production integration passed 895 staged and 888 fallback browser checks, typecheck and build. The initial unit run timed out on a single existing 320k-record VE test under concurrent load. A separate rerun passed the full six-test file. Idle Analyzer work still pending is listed in its [native stage status](../idle-analyzer/NATIVE_STAGE_STATUS.md). [Production deployment](https://github.com/PJawZK/EpicEFI-EpicScope/actions/runs/52738910716)

## Format evidence

EpicTuner 1.0.12's offline simulator wrote an ETL which it reopened and exported as CSV. In that sample, ETL was one ordinary Zstandard frame with no external dictionary, with an XXH64 low-32-bit content checksum and without a declared content size. The frame contained an `MLVLG` v2 payload. The measured sizes were 1,834,189 compressed and 6,559,282 expanded bytes. SHA-256 of the simulator recording was `fad81bb132cdc1af6483d7b8e15b2126411018acd92bebe0c0a10f9c529c1ad1`.

The payload carried a 24-byte fixed header, 2,220 field descriptors of 89 bytes each, and a recording info string of `EpicTuner Datalog`. The descriptors contain channel names, units and wire types. In this trace the row data was 8,880 bytes plus five framing/checksum bytes. Recorded `Time` was an IEEE 754 Float32 channel in seconds. There were 716 complete rows, two embedded counter transitions from 254 to 0, and zero inner CRC mismatches. The shared payload reader reported the two transitions as counter discontinuities. The simulator sample alone cannot establish EpicTuner's counter policy or whether a sample was lost at either transition. EpicScope leaves excluded samples invalid and does not synthesize missing points. The active duration was 18.702117919921875 seconds. The CSV displayed 18.702 seconds. Channel names and units matched 2,220 of 2,220. Across all 716 rows, RPM matched exactly, Time differed by at most 0.000500 s at CSV display precision, and MAP differed by at most 0.00000367 in the channel's recorded units.

EpicTuner's changelog identifies compressed ETL as its default recording and `.mlg` as its uncompressed interchange choice. An uncompressed `.etl` variant remains unverified. The installed offline CLI exposes an MLG dumper but no ETL decoder command. The public SDK exposes channels, units, row-relative time, and validity for opened logs. The public issue repository says the source is closed. No format version beyond this payload, firmware identifier, automatic INI/MSQ association, or crash-tail recovery guarantee has been established from a field recording. [Changelog](https://www.sgkembedded.com/epictuner/changelog) · [SDK manual](https://www.sgkembedded.com/epictuner/sdk/EpicTuner-SDK-Manual.md) · [EpicTuner public repository](https://github.com/AKCore/epictuner_public)

## Implementation and limits

The ETL adapter validates frame boundaries, present frame checksums, and the MLVLG v2 signature before exposing a decoded file. Truncated and corrupt outer frames are rejected. The existing recording index and CRC scan then validate the inner records before publication. Recorded Time is required for ETL. When the verified outer frame contains a physically incomplete inner row, the existing MLG policy retains complete rows and reports the incomplete tail.

Large ETLs stream into an origin-private file (OPFS). The compressed input retains the existing 128 MiB limit, which bounds the SHA-256 identity allocation. A feed contains at most sixteen 128 KiB Zstandard blocks. The writer drains up to 2 MiB of decoded output before receiving more input. The existing 64 MiB decoder window cap applies. Writable OPFS and Web Locks are required for disk backing. Where they are unavailable, decoded in-memory fallback is limited to 32 MiB and reports the storage requirement above that limit. The worker uses a synchronous OPFS file handle when supported and the worker-disabled path uses the asynchronous writable stream.

The cache key is the SHA-256 of the compressed input. The completion manifest binds it to the size, frame validation counts and a decoded content hash. Reopen checks the cached bytes in bounded slices before indexing again. A missing, incomplete or invalid cache entry is rebuilt from the compressed source. Aborted expansion and write failures discard unpublished files. A later cache miss collects incomplete directories left by an interrupted browser session. Committed storage can be evicted by the browser. The browser's site-data controls can release it when no active source uses it.

The MLG parser, clock admission, workspace and selective readers use the resulting browser File snapshot. Absolute byte offsets use safe JavaScript Numbers and Float64 record indexes. The existing UInt32 fields remain format header values, field offsets or row indexes. ETL bounds indexing to two million blocks before allocating the fixed index, with a matching bound in the variable-record scanner. ETL skips MLG's full column sidecar to avoid another decoded-size disk copy. Selective reads and existing bounded per-channel caches still apply. Independent Idle B uses the same content cache while retaining separate source ownership.

The Logger, channel catalog, Histogram/scatter, VE, Idle, and saved ranges consume the existing shared source and canonical time index. Analyses still require their normal channel coverage and tune inputs. The application's existing Idle comparison constraints remain in force. A/B markers in Logger denote positions in its active source. Independent recordings are loaded in Idle's comparison workflow, which accepts mixed MLG/ETL and keeps each clock separate.

## Direct laptop uploads

Fresh authenticated downloads of the December 27 and December 28 recordings matched Drive's current SHA-256 metadata. The objects have the same lengths as the historical transfer copies. Their bytes are identical up to the exact page-aligned discontinuities seen in the historical investigation. The first changed byte is at 8,388,608 for December 27 and 99,254,272 for December 28. There are 36,534,666 and 10,490,840 differing bytes respectively. In each comparison the last byte also differs. These observations localize the difference to the previous transfer copies and do not identify which step in that transfer introduced it.

| Direct recording | Compressed bytes | Expanded bytes | Channels | Complete checksum-valid rows | Recorded Time |
| --- | ---: | ---: | ---: | ---: | ---: |
| December 27 | 45,142,391 | 1,426,774,354 | 2,627 | 135,693 | 0–422.276611 s |
| December 28 | 109,925,474 | 4,920,028,970 | 2,563 | 479,653 | 0–1,552.273804 s |

Independent Zstandard CLI testing and block-scoped libzstd decoding verified a complete, checksummed frame in each direct copy. The MLVLG v2 scan verified every inner row checksum, zero partial row bytes, and strictly increasing finite recorded Time. December 28 matches all three user-reported EpicTuner values, including the duration rounded to 1,552.274 s. Raw first and last MAP were approximately 100.370 and 99.550 kPa for December 27, and 98.900 and 97.800 kPa for December 28. RPM was zero at both endpoints of both files. A separate EpicTuner per-channel reference export was unavailable.

The previous browser build explicitly rejected these valid originals at its 512 MiB decoded cap. Current builds use the disk-backed path above. Browser validation measurements are recorded below.

The private manifest keeps the current Drive object checksums and historical corrupted-transfer findings in separate collections. The SHA-pinned corrupted bytes remain outside Git as negative controls. The Drive IDs now resolve to the direct uploads.

## Large-file production browser validation

The measurements are individual Chromium runs on a shared Cloud host. Ready time runs from file selection through outer and inner validation and source publication. Peak is sampled page JavaScript heap, excluding worker memory and filesystem storage. Tail access measures navigation until the independent ending MAP value was visible. Reuse skips decompression and revalidates the backing file and inner records. These measurements do not establish a general reopen speedup.

| Direct recording and mode | Cache | Ready (s) | Page JS peak (MiB) | Tail access (ms) | OPFS bytes |
| --- | --- | ---: | ---: | ---: | ---: |
| December 27 staged | built | 160.63 | 370.2 | 319 | 1,426,775,339 |
| December 27 staged | reused | 229.55 | 370.4 | 291 | 1,426,775,339 |
| December 27 forced fallback | built | 142.84 | 374.8 | 285 | 1,426,775,339 |
| December 27 forced fallback | reused | 72.05 | 327.8 | 169 | 1,426,775,339 |
| December 28 staged, initial run | built | 281.12 | 655.3 | 202 | 4,920,029,955 |
| December 28 staged, disk-backed profile | built | 558.97 | 687.0 | 188 | 4,920,029,955 |
| December 28 staged, disk-backed profile | reused | 401.74 | 857.3 | 180 | 4,920,029,955 |
| December 28 forced fallback, disk-backed profile | built | 710.08 | 588.4 | 302 | 4,920,029,955 |
| December 28 forced fallback, staged cache | reused | 464.85 | 1613.4 | 160 | 4,920,176,105 |

Both December 27 modes reproduced the checked record count, channel count, recorded-Time endpoint and tail MAP value and restored a saved range after unload. The initial December 28 staged import reproduced its independent record count, channel count, recorded-Time endpoint and MAP beyond 4 GiB. Attempts on an almost full temporary volume hit browser storage errors during large-file acceptance. The dedicated disk-backed profile repeated the December 28 staged import and reused the completed storage at the same filesystem usage. Forced fallback also imported December 28 from cold storage and matched the staged record count, channel count, recorded Time and tail MAP. An earlier concurrent fallback run exceeded the test harness’s ten-minute window during validation. The longer run completed without a parser error. Forced fallback also reopened the staged cache and restored the saved range. The last filesystem observation includes the small MLG B sidecar created during the Idle check. Concurrent processes and retained viewer state affect the measured times and heap peaks. After reopen, it restored the saved range, checked scoped channel publication in Histogram and Scatter, exercised the VE missing-tune gate, and produced an Idle Stability comparison against a separate MLG. A matching tune was unavailable for numerical VE acceptance.

Web CI passed 1,232 unit tests, 1,805 browser checks, typecheck and production build. Production-browser quota tests rejected an insufficient-storage import in both modes and discarded partial files. Cancellation discarded an in-flight worker payload without publishing a source. Forced fallback without Web Locks accepted the small simulator recording and rejected the large original at the 32 MiB memory limit while retaining the accepted source. The interrupted-manifest browser case verifies cleanup on the next import.

Both preserved corrupt transfers were SHA-verified and rejected in current staged and fallback builds. The accepted source remained active. All three SHA-verified original MLGs reproduced the prior tune-free numerical audit and native production Diagnostics and navigation checks, with Inline marker placement for CHDL.

## Historical corrupted transfer copies

The earlier private Drive objects matched the original manifest by size and SHA-256 before their replacement. Both start with the same checksum-enabled, dictionary-free Zstandard header as the simulator, with a 2 MiB window and no declared decoded size. The independent `zstd` decoder returned a corruption error for each original. The first structurally invalid block headers were at the offsets below. A complete final frame and its advertised checksum could not be verified.

| Recording | Compressed bytes | Invalid compressed block offset | Decoded prefix channels | Row stride |
| --- | ---: | ---: | ---: | ---: |
| December 27 | 45,142,391 | 8,388,946 | 2,627 | 10,513 bytes |
| December 28 | 109,925,474 | 99,256,937 | 2,563 | 10,257 bytes |

The independently decoded leading bytes contain `MLVLG` v2 headers and `EpicTuner Datalog` metadata. The December 27 descriptors contain 1,693 Int32 and 934 Float32 channels. The December 28 descriptors contain 1,667 Int32 and 896 Float32 channels. Both have `Time` in seconds (Float32), `RPM` in RPM (Int32), and `MAP` in kPa (Float32). An eight-row prefix check passed every inner row checksum in each file. Time began at zero and reached 0.203581 s and 0.004529 s respectively in those checks. This is prefix evidence only. Full record counts, duration, clock authority, and per-channel numerical results remain unverified.

Production import rejected both historical copies before admitting a source and retains the previously accepted recording. No EpicTuner CSV reference for either original was available in the private fixture folder. The valid simulator recording still supports the successful import and cache controls. No parser compatibility change is supported by this evidence. The standard decoder errors and the missing frame checksum prevent using partial decompression as an authoritative recording.

## Regression evidence and manual acceptance

- The unload fix flushes a pending source-specific save before releasing the active recording. The native regression saves an A/B range and unloads in the same JavaScript turn. It failed before the fix and tests restoration on reopen.
- Thirteen production-browser checks passed. Both modes rejected both historical corrupted copies and preserved the accepted simulator source. The control uses the complete simulator ETL for Diagnostics ZIPs, channel publication to Histogram and Scatter, immediate unload and reopen, and staged OPFS reuse. The synthetic browser cases exercise independent MLG and ETL comparison ownership.
- Production Idle Stability comparison published separate recordings with both directions of simulator ETL and test MLG. VE opened and kept Run disabled without tune inputs.
- All three original MLG archive and recording hashes matched the private manifest. The tune-free audit exactly matched the prior baseline, including 69,566, 159,022 and 93,759 complete records. Forced fallback production replays matched the expected clock, CRC, counter and tail findings in native Diagnostics ZIPs. Navigation and marker inspection passed, using Inline placement for the CHDL marker.
- Compare selected channels with an independent EpicTuner export if available. Historical MLG INI/MSQ-dependent numerical acceptance remains deferred.
- Keep the recordings outside Git. Keep ETL off main pending manual acceptance.
