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

## Final automated gate

Typecheck and production build passed. Vitest passed 1,221 tests across 164 files. Chromium passed 1759 checks across staged worker and forced fallback, including stale fallback completion, saved-scope publication, and the 320,005-record fixture. The build retained its bundle-size advisory.

The gate ran on the recovery branch with Node 24.22.3 and Chromium 156. The production replay and source-invariant results cover all three original inputs. The November replays used the same production build as the other six replays.
