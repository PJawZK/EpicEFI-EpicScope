# EpicTuner ETL integration and validation

## Integration baseline

Production main is based on `23685d7a414dd38140cb28fa189d666d09ba4b6a`. It includes Idle Analyzer and the accepted recovery commit `10f5360`. The diff from recovery contains only handoff documentation. The production integration passed 895 staged and 888 fallback browser checks, typecheck and build. The initial unit run timed out on a single existing 320k-record VE test under concurrent load. A separate rerun passed the full six-test file. Idle Analyzer work still pending is listed in its [native stage status](../idle-analyzer/NATIVE_STAGE_STATUS.md). [Production deployment](https://github.com/PJawZK/EpicEFI-EpicScope/actions/runs/52738910716)

## Format evidence

EpicTuner 1.0.12's offline simulator wrote an ETL which it reopened and exported as CSV. In that sample, ETL was one ordinary Zstandard frame with no external dictionary, with an XXH64 low-32-bit content checksum and without a declared content size. The frame contained an `MLVLG` v2 payload. The measured sizes were 1,834,189 compressed and 6,559,282 expanded bytes. SHA-256 of the simulator recording was `fad81bb132cdc1af6483d7b8e15b2126411018acd92bebe0c0a10f9c529c1ad1`.

The payload carried a 24-byte fixed header, 2,220 field descriptors of 89 bytes each, and a recording info string of `EpicTuner Datalog`. The descriptors contain channel names, units and wire types. In this trace the row data was 8,880 bytes plus five framing/checksum bytes. Recorded `Time` was an IEEE 754 Float32 channel in seconds. There were 716 complete rows, two embedded counter transitions from 254 to 0, and zero inner CRC mismatches. The shared payload reader reported the two transitions as counter discontinuities. The simulator sample alone cannot establish EpicTuner's counter policy or whether a sample was lost at either transition. EpicScope leaves excluded samples invalid and does not synthesize missing points. The active duration was 18.702117919921875 seconds. The CSV displayed 18.702 seconds. Channel names and units matched 2,220 of 2,220. Across all 716 rows, RPM matched exactly, Time differed by at most 0.000500 s at CSV display precision, and MAP differed by at most 0.00000367 in the channel's recorded units.

EpicTuner's changelog identifies compressed ETL as its default recording and `.mlg` as its uncompressed interchange choice. An uncompressed `.etl` variant remains unverified. The installed offline CLI exposes an MLG dumper but no ETL decoder command. The public SDK exposes channels, units, row-relative time, and validity for opened logs. The public issue repository says the source is closed. No format version beyond this payload, firmware identifier, automatic INI/MSQ association, or crash-tail recovery guarantee has been established from a field recording. [Changelog](https://www.sgkembedded.com/epictuner/changelog) · [SDK manual](https://www.sgkembedded.com/epictuner/sdk/EpicTuner-SDK-Manual.md) · [EpicTuner public repository](https://github.com/AKCore/epictuner_public)

## Implementation and limits

The ETL adapter validates frame boundaries, optional frame checksums, and the witnessed payload signature before handing an in-memory byte source to the existing index, CRC, and selective channel machinery. It requires an admitted recorded Time channel and rejects an ETL that would fall back to the row header clock. It does not infer a clock from timestamps of a different version. Complete concatenated frames are supported and covered by synthetic tests. Truncated or corrupt outer frames are rejected. After a valid outer frame, the existing payload reader can retain complete inner rows and surface incomplete-tail diagnostics.

Expansion normally runs in a worker. Worker-disabled browsers can expand through the fallback. The adapter bounds the compressed input at 128 MiB, the decoder window at 64 MiB, and total decoded bytes at 512 MiB. It explicitly rejects foreign containers, unsupported payload versions, dictionary-dependent frames, and unknown clocks. It expands again on each open. The primary source identity uses SHA-256 of the original compressed bytes so the existing caches and saved scopes are indexed by stable recording identity. Independently loaded Idle B retains separate ownership. ETL imports retain ETL format and compressed size in source and export metadata. Shared payload diagnostics still carry their MLG-specific codes.

The Logger, channel catalog, Histogram/scatter, VE, Idle, and saved ranges consume the existing shared source and canonical time index. Analyses still require their normal channel coverage and tune inputs. The application's existing Idle comparison constraints remain in force. A/B markers in Logger denote positions in its active source. Independent recordings are loaded in Idle's comparison workflow, which accepts mixed MLG/ETL and keeps each clock separate.

## Original recording investigation

The two private Drive originals match the supplied manifest's exact sizes and SHA-256 values. Both start with the same checksum-enabled, dictionary-free Zstandard header as the simulator, with a 2 MiB window and no declared decoded size. The independent `zstd` decoder returned a corruption error for each original. The first structurally invalid block headers were at the offsets below. A complete final frame and its advertised checksum could not be verified.

| Recording | Compressed bytes | Invalid compressed block offset | Decoded prefix channels | Row stride |
| --- | ---: | ---: | ---: | ---: |
| December 27 | 45,142,391 | 8,388,946 | 2,627 | 10,513 bytes |
| December 28 | 109,925,474 | 99,256,937 | 2,563 | 10,257 bytes |

The independently decoded leading bytes contain `MLVLG` v2 headers and `EpicTuner Datalog` metadata. The December 27 descriptors contain 1,693 Int32 and 934 Float32 channels. The December 28 descriptors contain 1,667 Int32 and 896 Float32 channels. Both have `Time` in seconds (Float32), `RPM` in RPM (Int32), and `MAP` in kPa (Float32). An eight-row prefix check passed every inner row checksum in each file. Time began at zero and reached 0.203581 s and 0.004529 s respectively in those checks. This is prefix evidence only. Full record counts, duration, clock authority, and per-channel numerical results remain unverified.

Production import rejects both originals before admitting a source and retains the previously accepted recording. No EpicTuner CSV reference for either original was available in the private fixture folder. The valid simulator recording still supports the successful import and cache controls. No parser compatibility change is supported by this evidence. The standard decoder errors and the missing frame checksum prevent using partial decompression as an authoritative recording.

## Regression evidence and manual acceptance

- The unload fix flushes a pending source-specific save before releasing the active recording. The native regression saves an A/B range and unloads in the same JavaScript turn. It failed before the fix and tests restoration on reopen.
- Thirteen production-browser checks passed. Both modes rejected both originals and preserved the accepted simulator source. The control uses the complete simulator ETL for Diagnostics ZIPs, channel publication to Histogram and Scatter, immediate unload and reopen, and staged OPFS reuse. The synthetic browser cases exercise independent MLG and ETL comparison ownership.
- Production Idle Stability comparison published separate recordings with both directions of simulator ETL and test MLG. VE opened and kept Run disabled without tune inputs.
- All three original MLG archive and recording hashes matched the private manifest. The tune-free audit exactly matched the prior baseline, including 69,566, 159,022 and 93,759 complete records. Forced fallback production replays matched the expected clock, CRC, counter and tail findings in native Diagnostics ZIPs. Navigation and marker inspection passed, using Inline placement for the CHDL marker.
- Recheck the originals with complete EpicTuner re-exports or the producing EpicTuner version and independent CSV references. Then validate full counts, trusted clock, numerical values, and original-based Logger and analyzer workflows. Historical MLG INI/MSQ-dependent numerical acceptance remains deferred.
- Keep the recordings outside Git. Keep ETL off main pending manual acceptance.
