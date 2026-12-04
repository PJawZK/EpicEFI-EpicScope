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

## Manual UI acceptance

Use the [recovery browser preview](https://pjawzk.github.io/EpicEFI-EpicScope/previews/pr-469/) with the three private MLGs supplied locally. Compare [preview metadata](https://pjawzk.github.io/EpicEFI-EpicScope/previews/pr-469/preview-meta.json) with the recovery tip in [draft PR #469](https://github.com/PJawZK/EpicEFI-EpicScope/pull/469).

1. Open each original in Logger and verify the recorded-Time label, origin and extent in Parser Diagnostics. Check the original record and CRC counts above and confirm Oct 25 still shows the incomplete-tail notice.
2. Zoom from overview into raw and dense traces. Confirm CHDL and Oct 25 header regressions stay in inactive diagnostics, recovered CRC attempts leave valid continuity, and unrecovered CRC intervals use trusted-neighbor anchors. Check hover, duplicate-time selection, timeline playback and viewport transitions.
3. Exercise A/B, saved ranges and reload. Confirm legacy scopes are backed up and reset when the clock changes. Confirm layouts and channel selections survive. Verify source replacement and unload clear stale results without discarding tune or manual edits.
4. Export Diagnostics and verify the clock policy, trusted CRC anchors and Oct 25 tail details. Note any correctness or responsiveness issue before accepting the branch.

## Final automated gate

Typecheck and production build passed. Vitest passed 1,225 tests across 164 files. Chromium passed 1,759 checks across staged worker and forced fallback, including stale fallback completion, saved-scope publication, and the 320,005-record fixture. The build retained its bundle-size advisory.

The gate ran on the recovery branch with Node 24.22.3 and Chromium 156. The production replay and source-invariant results cover all three original inputs. All eight replays were repeated after the diagnostics export fix using the same production build.
