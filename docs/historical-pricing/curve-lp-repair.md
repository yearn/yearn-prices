# Curve LP incident repair (#61 and #62)

The dated manifest in `src/prices/rejected-observations-2026-10.json` contains the
28 asset-days already targeted by the repair script, including all eight yBUSD
observations in #61. It is an immutable migration input. Add later incidents in a
new migration rather than editing this snapshot.

## Containment and deployment order

1. Run migrations before deploying the new worker or starting the updated jobs.
   The normal main-branch deployment already enforces this order. Migration
   `20261015000100` seeds `rejected_price_observations`, archives the original rows
   (including price, source and timestamps) in `quarantined_token_prices`, and
   removes them from `token_prices`. It does not require archive RPC access.
2. The database trigger prevents both `defillama` and `defillama-alias` from being
   reinserted for these targets, including by an older warmup process. Rejected
   writes are archived and skipped. Application writers also reject the incident
   targets before optional RPC validation. Unknown tokens retain the generic
   guard's existing fail-open behavior; confirmed invalid observations do not.
3. Deploy the worker. Historical SQL reads exclude rejected observations before
   source priority is applied, including exact, batch, range and explicit-source
   requests. A target without another stored source returns the normal missing
   result. Source adapters and dependency validation also exclude these provider
   observations, so they cannot become inputs to new derived prices.
4. The worker uses historical edge-cache revision `2026-11-curve-write-down-v3` for
   every exact, batch and range cache key, including source-filtered combinations.
   Pre-incident Cache API entries become unreachable on deployment. New complete
   closed-day responses use `public, s-maxage=2592000, max-age=3600`.
   Subsequent repairs must bump `HISTORICAL_CACHE_REVISION` to become visible at the edge.

Previously delivered browser or downstream immutable responses cannot be
revoked by a worker deployment. Consumers must purge their own saved responses
or re-fetch with `revision=2026-11-curve-write-down-v3` appended to the public URL,
including batch/range and source-filtered URLs. Keep using this revision on those
URLs while refreshing affected TVL/reference-price data. This query parameter is
accepted by existing routes and gives downstream caches a new URL. Internal
`_price_cache_revision` is controlled by the worker and cannot opt back into an
old cache. Do not claim the incident is resolved until consumer refresh and API
verification are complete.

## Dated replacement prices

With the normal database and archive `RPC_URL_1` configuration, capture a dry run:

```bash
bun run scripts/repair-curve-lp-outliers.ts > curve-lp-dry-run.jsonl
```

Review each target's status and the full derived path, including historical block,
Curve reserves, supply, and constituent prices. Replacements must come from the
Curve reserve adapter at the requested date; later prices are never copied back.
A separate read budget is used for each target. No new DefiLlama HTTP calls are
made by this repair: constituent market prices come from accepted stored rows,
and the existing adapters resolve conversions on chain.

Apply the reviewed repair with:

```bash
bun run scripts/repair-curve-lp-outliers.ts --write > curve-lp-write.jsonl
```

Quarantine commits before RPC work. An unavailable replacement leaves a gap and
exits nonzero, while the rejected payload remains in the quarantine archive.
Rerunning retries targets with no replacement even though their original provider
rows have already been removed. Existing accepted prices are preserved. The
manifest's delete-only yETH target remains a gap unless an accepted source exists.

The quarantine migration deliberately has no automatic rollback that could make
invalid prices selectable again. Releasing a provider target requires a reviewed
forward migration and a corresponding application-policy change, backed by new
historical evidence.

## Verify after deployment and repair

For the eight yBUSD timestamps below, compare stored accepted rows with the exact,
batch and range APIs using default selection and `source=defillama`,
`source=defillama-alias`, `source=curve`, and `source=derived`:

```text
1780444799 1780531199 1780617599 1780703999
1780790399 1780876799 1780963199 1781049599
```

The LP is `ethereum:0x3b3ac5386837dc563660fb6a0937dfaa5924333b`. The two rejected
provider filters must return 404 for exact requests and omit the observations
from batch/range. Default selection must use an accepted replacement or report
missing; `curve`/`derived` must match the corresponding stored source. Inspect
both normal server requests and consumer re-fetches with the public revision.
Retain the JSONL repair evidence and invalidate/recollect affected downstream
constant-price reference and TVL observations before closing #61.

Regression cases are in `test/integration/price-quarantine.integration.test.ts`,
`test/scripts/repair-curve-lp.test.ts`, and the source, finalization and cache tests.

## sUSD Optimism parity repair (#74)

From 2026-07-01 to 2026-10-20 the warmup stored DeFiLlama rows for Optimism sUSD
(`0x8c6f28f2...`) at exactly 1.000, and for the sUSD3CRV-f LP (`0x061b8712...`) at
virtual_price x $1. Real sUSD price per Chainlink was $0.23-0.40.
Quarantined: both provider tokens x 112 days (224 rejections, `defillama` and
`defillama-alias`), plus every `derived` Optimism row in that window for the
dependent tokens derived from Optimism sUSD.
Consumers must re-fetch with `revision=2026-11-susd-quarantine-v1`.
Replacement comes from the Chainlink sUSD/USD feed plus graph re-derivation, never from provider rows.

Write-down overrides serve depleted alETH/ETH and msETH/ETH LPs at zero from their incident cutoffs, without storing zero rows. Explicit source filters bypass overrides on historical routes only; spot always applies them. Spot and historical edge keys use `2026-11-curve-write-down-v3`. Spot Enso quotes for known Curve LPs (an accepted `curve` row exists) reject zero supply and retain the 4x virtual-price bound; RPC and DB failures remain fail-open.


## Native ETH legs dropped since #106 (2026-11-10 to 2026-12-01)

Some Curve ETH pools list WETH from `coins(i)` but unwrap deposits and hold native
ETH. These include CurveCryptoSwap2ETH factory pools and both tricrypto-ng pools.
Their `WETH.balanceOf(pool)` is zero. #106 values each coin at what the pool holds,
so from its deployment (first affected row created 2026-11-10 19:49 UTC) these
pools were priced without their ETH leg. That is roughly half their value,
because volatile two-coin pools hold about equal value on each side.
The adapter now counts the pool's native balance for the wrapped native coin.

### How the affected rows were identified

The identification was read-only.

1. All `derived` rows created or updated since 2026-11-10 19:45 UTC: 8,748 rows,
   933 tokens.
2. Each token was resolved as a Curve pool at its latest such day. A pool
   qualified when a WETH coin's `balanceOf` was below `balances(i)` while the
   pool held native ETH. 19 LPs, all on Ethereum, met this.
3. Downstream tokens were added through `vault_underlying_map`, on-chain
   `asset()`/`token()` wrappers, and Curve pools holding an affected LP: 16 more.
4. Every candidate row (183, of which 180 are closed days) was re-priced in a
   dry run with the fixed adapter.
   - 139 rows changed by more than 1%: stored/re-priced ratio 0.37–0.75, median
     0.50. They are listed in `curve-native-eth-rows.csv` and
     `curve-native-eth-reprice-manifest.json`.
   - 41 rows were unchanged. These are mostly vault rows whose LP had a market
     price that day.
   - 3 rows are provisional rows for the open day, which the live path refreshes.

A cross-check over all 8,748 rows found 4 tokens outside this list with a
single-day 0.3–0.7x dip. None has a WETH leg or an affected constituent.

| Token | Address | Kind | Corrupted rows |
|---|---|---|---|
| ETH MATIC-f | `0xd8eb58d76af99547333cfeeb6a0f9bd1a63b6492` | Curve LP | 18 |
| crvCVXETH | `0x3a283d9c08e8b55966afb64c515f5143cf907611` | Curve LP | 14 |
| YFIETH-f | `0x29059568bb40344487d62f7450e78b8e6c74e0e5` | Curve LP | 13 |
| crvUSDETHCRV | `0x4ebdf703948ddcea3b11f675b4d1fba9d2414a14` | Curve LP | 6 |
| crvUSDCWBTCWETH | `0x7f86bf177dd4f3494b841a37e810a34dd56c829b` | Curve LP | 6 |
| crvUSDTWBTCWETH | `0xf5f5b97624542d72a9e06f04804bf81baa15e2b4` | Curve LP | 6 |
| OHMETH-f | `0x3660bd168494d61ffdac21e403d0f6356cf90fd7` | Curve LP | 5 |
| PRISMAETH-f | `0xb34e1a3d07f9d180bc2fdb9fd90b8994423e33c1` | Curve LP | 5 |
| CLEVETH-f | `0x6c280db098db673d30d5b34ec04b6387185d3620` | Curve LP | 4 |
| BTCGHOETH | `0x8a4f252812dff2a8636e4f7eb249d8fc2e3bd77f` | Curve LP | 4 |
| crvGEARETH-f | `0x5be6c45e2d074faa20700c49ada3e88a1cc0025d` | Curve LP | 3 |
| crvSPELLETH | `0x8282bd15dca2ea2bdf24163e8f2781b30c43a2ef` | Curve LP | 3 |
| LDOETH-f | `0xb79565c01b7ae53618d9b847b9443aaf4f9011e7` | Curve LP | 3 |
| xETHETH-f | `0x16ead9a10b1a77007e6e329b076ad1fe97a6f7c0` | Curve LP | 2 |
| DYDXETH-f | `0x4acc1bf7d6a591016641325aa6664a1cd178f002` | Curve LP | 2 |
| crvTETH | `0xcb08717451aae9ef950a2524e33b6dcaba60147b` | Curve LP | 2 |
| ETH+ETH-f | `0xe8a5677171c87fcb65b76957f2852515b404c7b1` | Curve LP | 2 |
| crvUSDCWETHINV | `0x5426178799ee0a0181a89b4f57efddfab49941ec` | Curve LP | 1 |
| FXSETH-f | `0x90244f43d548a4f8dfecfad91a193465b1fad6f7` | Curve LP | 1 |
| yvCurve-MATIC-ETH-f | `0x63c5c0604ec410130c69c958acab81794f7a622f` | vault | 11 |
| yvCurve-CLEV-ETH-f | `0x3a51269e0707a3416044bad5066858a12198fcf5` | vault | 4 |
| yvCurve-YFIETH | `0x790a60024bc3aea28385b60480f15a0771f26d09` | vault | 4 |
| yvCurve-3CryptoUSDT-f | `0x7845ebf66c9575fc5f5a0dbb9a34a706ad997a3f` | vault | 3 |
| yvCurve-ETH+-f | `0x849dc56ceca7cf55abf5ec87910da21c5c7da581` | vault | 3 |
| yvCurve-3CryptoUSDC-f | `0xaa379c2aa72529d5ec0da8a41e2f41ed7fe4b48c` | vault | 3 |
| yvCurve-GEAR-ETH-f | `0x04c8bfe2eb09a1e2e9fa97a2fd970e06d87b43de` | vault | 2 |
| yvCurve-TriCRV-f | `0x3f34a7ef4f17528cbffb7817060941bcdac924fa` | vault | 2 |
| yvCurve-CVX-ETH-f | `0x75a291f0232add37d72dd1dcff55b715755ecdee` | vault | 2 |
| yvCurve-TriCryptoINV-f | `0x6949145469362f9eeab3c96ea41b51d9b4cc2b21` | vault | 1 |
| yvCurve-TriCryptoGHO-f | `0xbf2bd27f8c4b38abdcad6d3e37445343cb0630ef` | vault | 1 |
| yvCurve-T-ETH-f | `0xd6b2f4f0586bcfc9b1bf5cd8e22546add7b81a64` | vault | 1 |
| yvCurve-OHM-ETH-f | `0xe510e87d0ef7d987ed1baf8e1d7aaef5b9e3db42` | vault | 1 |
| yG-yvCurve-YFIETH | `0x7fd8af959b54a677a1d8f92265bd0714274c56a3` | wrapper | 1 |
finalized 91

### Correction

Run from merged main after the fix is deployed, dry run first:

```bash
bun run repair:historical --manifest docs/historical-pricing/curve-native-eth-reprice-manifest.json \
  --reprice --budget-seconds 1800 --lease-seconds 2100 --out curve-native-eth-dry
bun run repair:historical --manifest docs/historical-pricing/curve-native-eth-reprice-manifest.json \
  --reprice --write --budget-seconds 1800 --lease-seconds 2100 --out curve-native-eth-write
```

The write archives each old `derived` row to `quarantined_token_prices` (reason
`replaced-derived-reprice`) and inserts the re-priced row. Rows written by the old
code between this snapshot and the deployment are not in the manifest. Rerun the
identification for the 35 tokens above with `created_at`/`updated_at` after
2026-12-01 17:00 UTC and re-price them the same way.
