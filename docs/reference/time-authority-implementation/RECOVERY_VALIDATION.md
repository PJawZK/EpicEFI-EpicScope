# Recorded-Time recovery validation

The recovery branch reconstructs the missing work from `ea2da15b8af791023d0cc5ffc980f6b7528a3fc9`. The [header-clock baseline](RECOVERY_BASELINE.md) and its replay results are separate from the activated recovery build.

| Stage | Commit | Checkpoint |
| --- | --- | --- |
| 3 | `294eadc` | Eligible original-index queries, deterministic duplicate membership, causal interpolation and zero-duration temporal handling |
| 4 | `ccb7d31` | Fixed/general framing-time capture with identical source-read traces, shared CRC-gated candidate resolution |
| 5 | `142c9ed` | Backup and reset for incompatible saved time scopes, preserving reusable workspace structure |
| 6 | `2f735ce` | Clock provenance, inactive header observations, trusted source-index anchors for CRC evidence |
| 7 | `d05be8d` | Atomic worker/fallback activation, no-trusted-time rejection, stale-load protection and large-fixture coverage |

The recorded-clock path retains original source order and uses one normalization origin. Eligible duplicate observations remain separate. Backward interpolation stays within the source run and observation anchor. Gaps from unrecovered CRC attempts break interpolation and traces. Wire-recovered retry attempts can be traversed between trusted endpoints. The existing original clock remains available as a whole-source fallback, with the reason in Parser Diagnostics.

## Original recording and production evidence

The [source invariants](RECOVERY_SOURCE_INVARIANTS.json) compare complete offset, header-time, raw-tick, counter and CRC validity arrays before and after activation on CHDL, Oct 25, and Nov 01. Decoded Time, RPM and MAP ranges and their validity arrays also match. Eligible adjacent duplicate counts are 13,078, 28,887, and 15,597 respectively. All three selected extents match the research audit.

The [production-bundle replay results](RECOVERY_PRODUCTION_REPLAYS.json) cover staged worker and forced fallback. Each fresh Chromium context loads the built app through Vite Preview and uses its normal MLG file input. The replay asserts the loaded recording, validated Ready status, record and CRC counts, tail notice, selected-clock provenance, inactive header regressions, and absence of browser exceptions. Staged cases observe the real worker’s indexed/validated messages. The timings are single-run file-selection-to-Ready observations in the cloud environment.

The production synthetic replay uses [the recorded-Time fixture](../../../tests/fixtures/recorded-time-mlg.ts) with 320,005 complete records, duplicate decoded Time, one CRC-excluded outlier and a retained four-byte physical tail. Its SHA-256 is `79963e10afeddfdb47cb6f90fb2e71384049aca978e6d74c603d74135213f2ad`.

All eight production replays passed. The three November 1 parts reconstructed a 655,524,361-byte MLG with SHA-256 `4282efddcd4386e5abc94002caa198aba02c76824ce6e71343d79db524867481`, matching the audit. Both modes reported 93,759 records, 240 recovered CRC records, 3 unrecovered CRC records, and a recorded-Time extent of 0–1,449,581.0546875 ms. The offline integrity audit confirmed those record and CRC counts. Matching original INI/MSQ files are still needed to verify original tune-dependent workflows. Manual UI acceptance remains pending.

## Coverage audit

The original local gate reported 1,246 unit tests, 1,771 Chromium checks, and eight production replays. The original Stage 3–7 test sources are unavailable. The reconstructed gate counts describe this branch's execution. The coverage below compares behavior against the [canonical design](../../MLG_CANONICAL_TIME_AUTHORITY_DESIGN.md#required-implementation-validation).

| Design area | Verified evidence | Remaining coverage |
| --- | --- | --- |
| Clock admission and wire identity | Fixed and general framing, CRC-gated origins, missing/reset/constant/invalid and ambiguous clocks, F32 quantization, integer scaling and unsafe I64, raw ticks, marker offsets and partial tail. The supported format uses F32 and signed I64 rather than F64. | Unsupported types remain parser errors. |
| Eligibility, ties and temporal continuity | Original-index lookup and range membership, eligible duplicate ties, anchored interpolation, recovered/unrecovered gap behavior, raw/dense continuity, and three-original range membership oracle. | Review raw/dense transitions and hover on original recordings during manual acceptance. |
| Analysis and measurement integrity | Full-source sample-only RPM aggregates, original Time/RPM/MAP arrays and validity, tune-free Idle discovery and 100 ms RPM lookup comparisons. The existing synthetic suite covers VE proposal, delay and qualification, Idle, Boost, AFR, Ignition and other temporal consumers. | **Deferred** historical INI-dependent numerical validation. Original tune-dependent VE proposals, role binding and comparable analyzer outcomes require the matching INI/MSQ. |
| Atomic publication and source lifetime | Both production import modes, no-trusted-time rejection, stale fallback, accepted-source replacement, workspace backup/reset, retained manual edits and synthetic INI lifecycle. | Inspect migration feedback, manual edit retention and replacement on the real UI. No substitute INI was used for historical validation. |
| Diagnostics and export | Clock choice/reason/origin, inactive header observations, trusted CRC anchors, physical tail metadata, and immutable structured diagnostics export. | Manually inspect selected-clock anchors and the exported ZIP on an original. |
| Import and responsiveness | Production selection-to-Ready timings, actual import read count/bytes on each original, browser large-record fixture, bounded query tests, three sidecar states, and October main-thread and worker-message observations. | Single-run timings are observational. Dedicated worker-copy peak memory and repeatable performance baselines remain unverified. |

### Original recordings without INIs

The [tune-free numerical evidence](RECOVERY_TUNE_FREE_NUMERICS.json) was produced by `node scripts/audit/mlg-time-recovery.mjs <CHDL.mlg> <Oct25.mlg> <Nov01.mlg>`. The original-index oracle checks both clocks against three inclusive windows. Changing the clock can move a measurement into or out of a numeric window while leaving the source sample untouched. Sample-only RPM aggregates, including invalid counts, are identical at unchanged original indices. CRC-excluded measurements have no selected recorded-Time coordinate, so time-scoped invalid counts omit those unplaced observations. The physical CRC counts remain in Parser Diagnostics.

Idle discovery uses the design's raw RPM threshold of 1,200 RPM, 8 s minimum duration and 250 ms maximum gap. Candidate counts change from 8 to 12 for CHDL, 32 to 58 for Oct 25, and 3 to 2 for Nov 01. The 100 ms lookup records only whether an eligible prior RPM bracket exists. These measurements exercise the temporal queries using the original logs and raw RPM. Historical calibration and VE proposal parity remain deferred. The full parser read trace totals match with and without activated recorded Time on all three files.

### Browser resource observations

The [browser resource evidence](RECOVERY_BROWSER_RESOURCES.json) covers the 320,005-record synthetic case with a newly built sidecar, sidecar reuse on reopening the same file, and OPFS disabled inside the worker. All three reached Ready with identical clock, CRC, and tail results. The OPFS-disabled worker ran serial CRC validation.

An instrumented Oct 25 import recorded main-thread long tasks, JS heap snapshots, and unique backing-buffer sizes delivered in worker messages. The staged path delivered 70,289,304 indexed buffer bytes and 4,134,572 validated buffer bytes. The longest observed main-thread tasks were 1,064 ms staged and 1,021 ms fallback. These observations identify responsiveness checks for manual acceptance. Browser JS heap snapshots and delivered buffer sizes do not measure worker-copy peak RSS or establish a performance baseline.

## Private fixture retrieval in Codex Cloud

The owner-only Google Drive **Test Fixtures** folder contains `EpicScope-fixture-manifest.json` and an **Original MLG Archives** subfolder. Use the authenticated Google Drive connector to list the supplied private folder and read the manifest. List the archive subfolder and match its three ZIP entries to the manifest by Drive ID, filename and size. Request each file as a streamed raw download with inline base64 disabled. Materialize the authenticated file references in the Cloud workspace. The connector-to-workspace transfer was verified for all three ZIPs and the manifest. Keep signed download URLs out of logs and handoffs.

Use an owner-only workspace directory outside the repository. Check ZIP sizes and SHA-256 values against the manifest before opening any archive. Require the exact listed ZIP members, extract only those regular files, and verify extracted sizes and SHA-256 values before selecting them in the browser. Preserve the October 25 file through physical EOF. This procedure uses Drive and the Cloud workspace and requires no connection to JZ-Main.

The verified files are `2026-10-21_07.35.29_CHDL.mlg`, `2026-10-25_15.20.05.mlg` and `2026-11-01_11.57.38.mlg`. The Drive **Tune and INI References** subfolder was empty at validation time. Historical INI/MSQ-dependent numerical validation stays deferred until the exact pairings are established.

## Cloud production replay on 2026-12-29

The Cloud replay used the production bundle at `b0fb6f243d00c8ffee01e1d1ba11f1137d3b16f2`, served by local Vite Preview, with Node 24.22.3 and headless Chromium 156.0.8078.79. It selected the SHA-verified files through the actual Logger file input and downloaded Diagnostics ZIPs through the application. Each completed replay checked ZIP integrity, clock selection and origin, record count, recovered and unrecovered CRC counts and continuity flags, trusted-neighbor anchors, counter diagnostics, inactive header observations, and physical-tail metadata. The replay observed drawn graph paths before and after wheel zoom, sought at two positions by mouse, stepped the cursor with Right Arrow, and opened a plotted integrity marker. The successful cases had no uncaught application exceptions.

| Original | Complete records | CRC recovered / unrecovered | Retry-like runs | Counter anomalies | Inactive header regressions | Trusted end (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| CHDL | 69,566 | 9 / 1 | 3 | 65 | 18 | 780,886.9697451591 |
| October 25 | 159,022 | 701 / 28 | 93 | 30 | 3 | 2,274,393.06640625 |
| November 1 | 93,759 | 240 / 3 | 8 | 5 | 0 | 1,449,581.0546875 |

All three selected recorded Time and had zero active time regressions. The October 25 import retained 159,022 complete records and reported the incomplete block at byte 1,102,854,995 with 1,197 of 6,929 bytes available. The file itself retained the incomplete bytes.

### Reported concerns

- **Graph marker.** CHDL showed a single CRC exclusion marker at 7.774 s with trusted neighbors at 7.198 and 7.774 s, corresponding to original records 18 and 20 around invalid record 19. The 18 header-clock regressions remained inactive Diagnostics observations. November 1 exposed the CRC warning at about 500.868 s. The October overview clustered nearby CRC diagnostics into fewer icons, and the click explanation identified the cluster. Recovered retries are recorded in Diagnostics and preserve trace continuity. No incorrect marker was reproduced in these cases. Exact channel, viewport, and interaction from the original report remain for manual comparison.
- **Counter discrepancy.** Exported counter discontinuities, CRC-valid retry-like runs, and CRC recoveries matched the manifest as three distinct counts. The wire counter is modulo 256 and the parser classifies known retry patterns before reporting the remaining counter anomalies. A counter anomaly does not by itself establish the number of missing samples. No count mismatch was reproduced.
- **INI warning.** The original replays loaded without an INI and showed an idle INI loader. A separate production browser control loaded the repository's `navigation.ini` with 16 catalog channels and no issue. Adding one deliberately unparseable Datalog entry kept the 16-channel catalog and produced one diagnostic issue. This confirms the warning state can accompany a successful catalog import. The exact historical warning could not be reproduced without the original input and warning details. Historical INI/MSQ-dependent numerical validation remains deferred.

### Confirmed October 25 sidecar failure in isolated Chromium storage

The October file consistently reached worker indexing, then fell back to the main thread in private, CDP-created browser contexts. Two instrumented attempts reported `MLG sidecar stripe 66 wrote 4294967288 bytes, expected 309888.` despite advisory quota estimates above the required size. The application recovered to Ready, and both native Diagnostics exports matched the expected clock, CRC, counter and tail evidence. The sidecar was unavailable in both attempts. The worker-fallback event in the application records the transition without the write error text. The exact Chromium storage limit was not established.

A fresh regular Chromium profile successfully built the October sidecar, with about 1.10 GB of origin filesystem usage on reopen. Reopening the same file after a page reload reported `sidecarStatus=reused` and zero sidecar build time. CHDL and November also reported `built` and then `reused` in isolated contexts. The storage-path failure is reproducible in the isolated context. Parser correctness and persisted reuse passed in the regular profile.

### Cloud timings and memory

Each cell reports one file-selection-to-validated-Ready observation as **seconds / peak sampled page JS heap in MiB / longest observed main-thread task in seconds**. The reopen followed a reload in the same context. Cold means a fresh origin/context without an existing sidecar. Host filesystem caches were uncontrolled.

| Original | Staged cold | Staged reopen | Forced main-thread fallback |
| --- | ---: | ---: | ---: |
| CHDL | 29.38 / 87.3 / 3.73 | 11.74 / 172.6 / 0.93 | 12.04 / 299.9 / 3.62 |
| October 25, regular profile for staged | 27.65 / 124.0 / 2.97 | 14.69 / 127.8 / 1.40 | 25.39 / 408.1 / 4.47 |
| November 1 | 30.12 / 95.8 / 3.58 | 11.62 / 111.3 / 0.92 | 25.19 / 271.2 / 4.20 |

The two captured October private-context attempts took 28.25 and 16.52 seconds after automatic fallback and peaked at 506.1 and 301.0 MiB of sampled page JS heap. Diagnostics reported about 4.5, 10.3 and 6.1 MiB of active trace ranges for CHDL, October and November respectively. Heap figures come from Chromium page samples at roughly 200 ms intervals plus the Ready sample. They can miss transients and exclude total process RSS, independent worker heaps, native allocations and GPU memory. Canvas instrumentation and Cloud resource contention can affect both timings and long tasks. The observed multi-second main-thread tasks warrant uninstrumented responsiveness checks on the target machine.

## Final recovery correction

The October write returned `4294967288`, the unsigned form of Chromium's native `FILE_ERROR_NO_SPACE` value `-8`. Chromium 156 uses a memory-backed filesystem for isolated storage. Its delegate checks allocatable memory before growing a backing buffer, including rounded growth for large allocations. The quoted origin quota is an accounting ceiling and does not reserve a contiguous buffer. In the incognito delegate the conditional return mixes a signed byte count and a file error, so the negative result can travel through the successful-count path as an unsigned value. This explains a no-space result below the reported quota. The limiting allocation size for a particular cloud trial depends on browser memory availability and was not measured. [Chromium memory delegate](https://github.com/chromium/chromium/blob/156.0.8078.79/storage/browser/file_system/obfuscated_file_util_memory_delegate.cc) · [Incognito file delegate](https://github.com/chromium/chromium/blob/156.0.8078.79/third_party/blink/renderer/modules/file_system_access/file_system_access_incognito_file_delegate.cc) · [Sync access handle](https://github.com/chromium/chromium/blob/156.0.8078.79/third_party/blink/renderer/modules/file_system_access/file_system_sync_access_handle.cc)

The worker now stops sidecar writes at the first failed batch, closes the access handle, and removes the partial data and manifest before finishing CRC and clock validation. The parser exports a recoverable sidecar diagnostic with the write result. The accepted source uses the validated recording and its original-file reader when no complete sidecar is available. The staged adapter still releases provisional channel priorities and terminates the worker after publication. A real worker failure still takes the existing main-thread fallback. A subsequent reopen can reuse a complete sidecar or make another build attempt. Failed allocation during sidecar setup also closes an acquired handle and removes the partial file where possible.

The October forced-fallback trace reproduced a 4.59 s renderer task in a microtask checkpoint. A separate trace with CPU sampling recorded a 2.39 s task, with about 1.18 s of self time in name normalization and additional time in its regex calls. Stacks attributed it to semantic channel-role resolution during Logger publication. Resolution now caches normalized channel identities by definition and normalized aliases by role. Override precedence, matching rules, scores and order are retained.

Logger now has a **Diagnostic markers** visibility toggle for graph and overview overlays. Markers use category labels and symbols, show a compact category/time/count summary and expose technical evidence in expandable details. Same-category events group at overview scale and separate as the viewport narrows. Parser findings, CRC continuity and trusted-neighbor anchors are retained. The browser regression suite exercises marker visibility and detail expansion, legacy scope backup, same-clock saved-range reopen, source replacement and unload.

### Replay after the correction on 2026-12-30

All nine planned production replays passed on the SHA-verified originals, plus two October isolated-profile reproductions. Each staged trial completed worker indexing and validation. The October isolated-profile attempts reproduced `-8`, reached Ready without restarting the parser on the main thread, exported one sidecar warning, and left neither `columns.bin` nor `manifest.json`. Reopen retried the allocation and again completed on the worker. The regular-profile October and November trials and the isolated CHDL trials each built and reused a complete sidecar. A November isolated attempt under concurrent load also hit the storage error and completed validation on the worker. Browser Diagnostics, graph interactions, CRC, counters, trusted-clock provenance and the October physical tail matched expectations. The offline tune-free audit exactly matched the historical JSON, and all six fixture hashes matched the manifest.

Each cell reports **seconds to Ready / peak sampled page JS heap in MiB / longest observed main-thread task in seconds**. These are individual observations across different browser profiles and cloud contention levels. October forced fallback used both tracing and CPU sampling.

| Original | Staged cold | Staged reopen | Forced fallback |
| --- | ---: | ---: | ---: |
| CHDL | 17.48 / 92.0 / 1.35 | 8.59 / 106.5 / 0.37 | 10.00 / 240.2 / 1.64 |
| October 25, regular profile for staged | 32.65 / 100.1 / 1.89 | 16.37 / 159.8 / 0.94 | 12.44 / 373.6 / 1.05 |
| November 1, regular profile for staged | 18.70 / 101.5 / 1.62 | 9.94 / 112.2 / 0.58 | 15.40 / 335.9 / 1.50 |
| October 25, isolated storage failure | 34.20 / 376.2 / 1.68 | 34.09 / 412.3 / 1.42 | — |

With the same combined tracing and CPU-sampling setup, the October forced-fallback longest renderer task fell from **2.39 s to 1.05 s**. Trace-marked file selection to Ready was **12.09 s before and 12.35 s after**. The earlier unprofiled Long Tasks observation was 4.47 s, and trace-only baseline reproduced 4.59 s. These measurements establish shorter blocking tasks in the measured replays. Import throughput, total process and worker memory, and the isolated storage allocation ceiling still need target-machine measurement.

The final gate passed typecheck, production build, 1,226 unit tests across 164 files, and 1,763 Chromium regression checks across staged-worker and forced-fallback configurations. Vite retained its bundle-size advisory.

## Manual UI acceptance

Use the [recovery browser preview](https://pjawzk.github.io/EpicEFI-EpicScope/previews/pr-469/) with the three private MLGs supplied locally. Compare [preview metadata](https://pjawzk.github.io/EpicEFI-EpicScope/previews/pr-469/preview-meta.json) with the recovery tip in [draft PR #469](https://github.com/PJawZK/EpicEFI-EpicScope/pull/469).

1. Open each original in Logger and verify the recorded-Time label, origin and extent in Parser Diagnostics. Check the original record and CRC counts above and confirm Oct 25 still shows the incomplete-tail notice.
2. Zoom from overview into raw and dense traces. Confirm CHDL and Oct 25 header regressions stay in inactive diagnostics, recovered CRC attempts leave valid continuity, and unrecovered CRC intervals use trusted-neighbor anchors. Check hover, duplicate-time selection, timeline playback and viewport transitions.
3. Exercise A/B, saved ranges and reload. Confirm legacy scopes are backed up and reset when the clock changes. Confirm layouts and channel selections survive. Verify source replacement and unload clear stale results without discarding tune or manual edits.
4. Export Diagnostics and verify the clock policy, trusted CRC anchors and Oct 25 tail details. Note any correctness or responsiveness issue before accepting the branch.
5. Repeat the original graph-marker interaction with its exact channels, viewport and action sequence. Toggle diagnostic markers, expand their technical details and confirm a grouped overview marker resolves to individual anchors when zoomed.
6. Measure uninstrumented import and navigation responsiveness on the target machine. Check October sidecar build and reuse in the intended browser profile. If isolated storage refuses the allocation, check that worker validation still reaches Ready with one recoverable warning and no usable partial sidecar.
7. Capture the original INI warning with the exact input and diagnostic text if it can be reproduced. Historical INI/MSQ-dependent numerical validation stays deferred.

## Final automated gate

Typecheck and production build passed. Vitest passed 1,225 tests across 164 files. Chromium passed 1,759 checks across staged worker and forced fallback, including stale fallback completion, saved-scope publication, and the 320,005-record fixture. The build retained its bundle-size advisory.

The gate ran on the recovery branch with Node 24.22.3 and Chromium 156. The production replay and source-invariant results cover all three original inputs. All eight replays were repeated after the diagnostics export fix using the same production build.
