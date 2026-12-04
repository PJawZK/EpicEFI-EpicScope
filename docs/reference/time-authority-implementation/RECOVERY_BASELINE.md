# MLG time-authority recovery baseline

The local recovery branch starts at `ea2da15b8af791023d0cc5ffc980f6b7528a3fc9`. This revision publishes header time in both import paths. It contains the inactive recorded-Time candidate resolver. These checks establish the baseline for recovery.

## Input verification

The outer ZIP members were streamed in numerical order into each original ZIP. ZIP extraction verified member CRCs. The extracted MLGs were hashed in full and compared against the [timestamp audit](../../MLG_TIMESTAMP_FALSE_POSITIVE_AUDIT_2026-11-10.md).

| Recording | SHA-256 | Bytes | Complete records | Recovered CRC | Unrecovered CRC |
| --- | --- | ---: | ---: | ---: | ---: |
| CHDL | `806ef8db10af7a4014072dd110c03cc5e9cb035f321571427756040d636f17fe` | 478,560,208 | 69,566 | 9 | 1 |
| Oct 25 | `de56d1d03458d2cde755ab903fc34e62f864c8962fe6d0e4d17df8d0c2961a13` | 1,102,856,192 | 159,022 | 701 | 28 |

The complete Oct 25 file includes the incomplete record at byte 1,102,854,995. The parser reported 1,197 present bytes out of 6,929 expected. Counts above were independently checked with `scripts/audit/mlg-integrity.mjs`.

Only parts 02 and 03 of the November 1 archive were available during baseline testing. The later [recovery validation](RECOVERY_VALIDATION.md) records November’s verified hash and both activated playback modes. The matching original INI/MSQ files remain unavailable.

The binary browser fixture was regenerated from the [320,005-record recipe](../../../tests/web/mlg-integrity.browser.mjs), including its four-byte incomplete tail. Its SHA-256 is `ae9074592ee48cc6836bdbd3e2ddecf031970dc92ae0bf7477cebfc5f6c43fdd`. The automated gate separately exercises the 320,005-observation [recorded-Time candidate](../../../tests/parsers/mlg/mlg-time-authority.test.ts). Both scenarios retain every complete source record.

## Production-bundle import replays

Chromium loaded the output of `npm run build` served by Vite Preview. Each case used a fresh browser context and selected a local file through the app’s MLG file input. The staged mode observed the real worker’s `indexed` and `validated` messages. The fallback mode disabled `Worker` before navigation. Both modes asserted the validated Ready state, record counts, recovered/unrecovered CRC counters, incomplete-tail status and absence of uncaught browser exceptions.

All six available imports passed. See the [replay results](RECOVERY_BASELINE_REPLAYS.json). These file-import replays establish baseline parity and leave original-tune workflows and manual UI acceptance pending.

## Baseline automated gate

Typecheck and production build passed. Vitest passed 1,212 tests across 164 files. Chromium passed 1754 checks in the staged and forced-fallback configurations. The production build retained its existing bundle-size advisory.
