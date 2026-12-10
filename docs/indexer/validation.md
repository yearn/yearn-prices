# DEX indexer validation report (milestone 1, Ethereum mainnet)

Three bounded windows were indexed end to end and compared with DeFiLlama and
Chainlink:

| Window (reported) | Indexed (with warmup) | Why this window |
|---|---|---|
| 2026-11-01 – 2026-11-30 | 2026-10-25 – 2026-11-30 | Most recent month; most open repair targets (222 asset-days, 16,294 queue rows) |
| 2024-06-01 – 2024-06-30 | 2024-05-25 – 2024-06-30 | Mid-history; dense blocked-asset targets |
| 2021-05-01 – 2021-05-31 | 2021-04-24 – 2021-05-31 | Oldest practical window; covers Multicall1 (pre-Multicall2) and Multicall2 days |

Warmup days are indexed but not reported. Each one seeds the 7-day median,
previous-day USD prices (dust filter) and previous-close TVL (outsized filter).
Per-window details, including all 51 assets, are in
[`validation/`](validation/) (`.md` and machine-readable `.json`).

RPC: one Tenderly gateway endpoint (`RPC_URL_1` from Doppler `prd`). Database:
the local docker Postgres. No production database was written and no migration
was run against production. Production was read only, with SELECTs, to
snapshot the targets (see below).

## Headline numbers

| | 2021-05 | 2024-06 | 2026-11 |
|---|---:|---:|---:|
| Majors (18 tokens): median error vs DeFiLlama, range across tokens | 0.19–0.93% | 0.04–0.62% | 0.02–1.09% |
| Anchors' DEX-only price vs Chainlink, median, range across tokens | 0.05–0.37% | 0.02–0.58% | 0.01–0.68% |
| Deepest 150 non-anchor tokens: token-days within 1% / 5% of DeFiLlama | 61% / 97% | 83% / 98% | 92% / 98% |
| … at confidence ≥ 0.8: within 1% | 66% | 96% | 100% |
| Tokens priced per day (avg) / with confidence ≥ 0.5 | 2,460 / 437 | 4,204 / 330 | 1,455 / 127 |
| Blocked-asset targets in window: priced / confidence ≥ 0.5 | 31 of 31 / 31 | 11 of 41 / 10 | 55 of 206 / 23 |
| Open queue rows in window: priced / confidence ≥ 0.5 | 32 of 69 / 31 | 15 of 2,948 / 10 | 706 of 16,294 / 307 |
| RPC requests per day | 102 | 185 | 236 |
| Swap logs per day | 242k | 285k | 206k |
| Wall clock per day (3 windows in parallel) | 56 s | 74 s | 64 s |

## 1. Majors: error distribution

Anchors (tokens with a Chainlink feed) are compared on their DEX-only price,
from pools against other anchors. Their stored price is the feed. Errors are
the absolute value of DEX / reference − 1, one observation per day.

| Token | 2021-05 vs DeFiLlama (median / p90 / max) | 2024-06 | 2026-11 | 2026-11 vs Chainlink (median / p90) |
|---|---|---|---|---|
| WETH | 0.64% / 1.44% / 5.60% | 0.08% / 0.17% / 0.24% | 0.10% / 0.25% / 0.36% | 0.10% / 0.27% |
| WBTC | 0.43% / 1.24% / 3.50% | 0.10% / 0.25% / 0.28% | 0.11% / 0.37% / 0.49% | 0.14% / 0.43% |
| USDC | 0.19% / 0.74% / 1.40% | 0.04% / 0.13% / 0.16% | 0.03% / 0.11% / 0.16% | 0.04% / 0.09% |
| USDT | 0.26% / 0.73% / 0.97% | 0.06% / 0.13% / 0.19% | 0.04% / 0.10% / 0.12% | 0.03% / 0.10% |
| DAI | 0.20% / 0.75% / 0.87% | 0.04% / 0.12% / 0.17% | 0.02% / 0.05% / 0.07% | 0.02% / 0.06% |
| CRV | 0.89% / 2.65% / 7.65% | 0.09% / 0.20% / 0.79% | 0.09% / 0.23% / 0.38% | 0.30% / 0.81% |
| YFI | 0.56% / 2.02% / 4.11% | 0.24% / 0.60% / 0.63% | 0.27% / 0.55% / 0.65% | 0.38% / 0.80% |
| CVX | 0.82% / 2.10% / 2.90% (15 days) | 0.59% / 0.99% / 1.78% | 0.30% / 0.68% / 0.75% | 0.68% / 1.54% |
| LINK | 0.27% / 1.83% / 2.74% | 0.21% / 0.36% / 0.40% | 0.20% / 0.48% / 0.49% | – |
| UNI | 0.36% / 0.88% / 3.03% | 0.16% / 0.32% / 0.39% | 0.21% / 0.49% / 0.52% | – |
| AAVE | 0.37% / 1.25% / 2.40% | 0.26% / 0.51% / 0.70% | 0.16% / 0.49% / 0.53% | – |
| MKR | 0.67% / 2.20% / 7.33% | 0.15% / 0.33% / 0.39% | 0.33% / 0.49% / 1.06% | – |
| LDO | 0.88% / 2.22% / 6.04% | 0.22% / 0.48% / 0.59% | 0.23% / 0.47% / 0.58% | – |
| stETH | 0.79% / 2.67% / 7.30% | 0.05% / 0.12% / 0.20% | 0.11% / 0.28% / 0.32% | 0.09% / 0.47% |
| FRAX | 0.40% / 0.83% / 1.15% | 0.04% / 0.10% / 0.30% | 0.03% / 0.18% / 0.18% | 0.01% / 0.03% |
| BAL | 0.57% / 1.70% / 5.71% | 0.44% / 0.86% / 1.16% | 1.09% / 2.34% / 2.76% | – |
| SNX | 0.31% / 1.91% / 4.53% | 0.29% / 0.78% / 1.08% | 0.24% / 0.71% / 0.96% | – |
| FXS | 0.93% / 2.53% / 4.21% | 0.62% / 1.32% / 1.90% | 0.85% / 1.52% / 2.44% | – |

Reading it:

- In 2024 and 2026 the DEX close is within ~0.3% of DeFiLlama for liquid majors.
  BAL and FXS are the outliers (about 1%). Both are priced mostly from Balancer
  weighted pools and thin v2/v3 pools. Balancer weighted spot and the
  candidate set for these two are worth a look in milestone 2.
- The 2021 gaps vs DeFiLlama are larger (WETH max 5.6% on the May 19 crash).
  The DEX close agrees with Chainlink at 0.13% median for WETH in the same
  window. DeFiLlama's matched 2021 samples are on average 21 minutes from the
  close (7 minutes in 2026), and on a 30% intraday move that alone is
  several percent. The reference is noisier in 2021, not the DEX price.
- The DEX vs Chainlink differences track Chainlink's deviation thresholds
  (0.5% for ETH/BTC, 1–2% for CRV/CVX/YFI): the feed lags, the pools do not.

### Calibration of the confidence score

Deepest 150 non-anchor tokens by median liquidity, one observation per token-day:

| Confidence | 2026-11: n / median / p90 / within 1% | 2024-06 | 2021-05 |
|---|---|---|---|
| ≥ 0.8 | 554 / 0.06% / 0.32% / 100% | 1,014 / 0.14% / 0.60% / 96% | 1,469 / 0.63% / 2.28% / 66% |
| 0.5 – 0.8 | 1,938 / 0.14% / 0.67% / 94% | 2,695 / 0.33% / 1.79% / 81% | 1,659 / 0.77% / 2.64% / 59% |
| 0.3 – 0.5 | 1,295 / 0.26% / 1.14% / 87% | 391 / 0.35% / 1.83% / 81% | 240 / 1.19% / 5.16% / 47% |
| < 0.3 | 489 / 0.14% / 3.67% / 86% | 188 / 1.90% / 10.88% / 39% | 20 / 0.76% / 2.59% / 70% |

Error grows as confidence falls, most clearly in the tails (p90). That is the
property the score needs. The low buckets are small in the deepest-150
sample by construction.

## 2. Blocked assets and their targets

**Targets.** The 726-target projection behind `coverage-snapshot.md` exists
only as gitignored local files that are no longer on any machine. I used the
current production state instead, with read-only SELECTs, on
2026-12-01T20:24Z:

- every open `historical_price_repair_queue` row (`completed_at IS NULL`) plus
  every `historical_price_gap_inventory` row for the 51 assets;
- minus days that already have a finalized `token_prices` row.

That gives **2,083 open asset-days**. It is larger than the snapshot's 795
because the queue has grown since. The list is committed as
[`blocked-asset-targets.json`](blocked-asset-targets.json).

| Window | Targets | Priced | Conf ≥ 0.5 | Assets priced (targets) |
|---|---:|---:|---:|---|
| 2021-05 | 31 | 31 | 31 | sBTC 31 (median conf 0.75, $97M depth) |
| 2024-06 | 41 | 11 | 10 | sBTC 11 (0.58, $3.5M). yPRISMA 0 of 30, see below |
| 2026-11 | 206 | 55 | 23 | mUSD 18 (0.65, $1.3M, 0.11% from DeFiLlama where it exists), sBTC 17 (0.24, $124k), yCRV 12 (0.31, $150k), sUSD 5 (0.60), pxETH 3 (0.26, $62k) |
| **Total** | **278** | **97** | **64** | |

Assets priced on every day of a window, whether or not they had a target
there:

- 2021-05 (9 assets): HBTC, TRYB, sUSD, DUSD, oBTC, rETH (StaFi), sEUR, mUSD, sBTC.
- 2024-06 (24 assets): pxETH, USD3, yETH, TRYB, dETH, dYFI, PUSd, sUSD, msETH, oBTC, rETH, sdYFI, msUSD, CTR, bLUSD, zunETH, XAI, xETH, mUSD, JPEG, clevCVX, yCRV, sBTC, ApeUSD.
- 2026-11 (13 assets, plus CTR on 18 days): pxETH, USD3, reUSD, sUSD, msETH, oBTC, rETH, msUSD, mUSD, clevCVX, yCRV, sBTC, ApeUSD.

Why the remaining targets are not priced:

- **No live market at the target date (most of 2026-11).** HBTC, USDaf, upYFI,
  sdYFI, dYFI and JPEG have pools, read every day as watchlist tokens. Their
  largest pool held $60 – $11.6k in November 2026, below the $20k floor.
  Surge USDf-aGHO has no DEX pool at all; it is a vault/LP token. The
  indexer declining to price these is the correct outcome.
- **Confidence gate (yPRISMA, 30 targets in 2024-06 and 30 in 2026-11).**
  yPRISMA's only deep pool is a $4M yPRISMA/PRISMA Curve pool. PRISMA is
  priced from one $220k PRISMA/ETH pool at confidence 0.27–0.35, below the 0.4
  propagation threshold, so yPRISMA is not reached. Lowering the threshold
  would price it at a compounded confidence of about 0.2. I left the
  threshold alone rather than tuning it to a target. It is a milestone-2
  decision.
- **Outside the windows.** The forex/synth assets (sKRW, ibKRW, sEUR, sGBP,
  sJPY, sAUD, sCHF, ibJPY, ibGBP, ibAUD, ibCHF) traded in the Iron Bank forex
  pools from Sep 2021 to 2023. Their targets fall in those months, which no
  window covers. sEUR was priced daily in 2021-05 from the Curve sEUR pool
  (2 hops).

### Whole open queue (chain 1)

| Window | Rows | Tokens | Tokens in any discovered pool (rows) | Priced rows (tokens) | Conf ≥ 0.5 |
|---|---:|---:|---:|---:|---:|
| 2021-05 | 69 | 8 | 3 (34) | 32 (2) | 31 |
| 2024-06 | 2,948 | 218 | 5 (112) | 15 (2) | 10 |
| 2026-11 | 16,294 | 1,091 | 154 (1,866) | 706 (74) | 307 |

The queue is dominated by vault shares, LP tokens and wrappers that never
trade on a DEX: only 11% of November's rows belong to a token that appears in
any pool. The indexer is a source for the underlying long-tail tokens,
not for the wrappers, which stay with the existing on-chain adapters. Of the
November rows whose token has a pool, 38% are priced.

## 3. Quality behaviour observed

- **Trade filters** (November averages per day): ~30–47k dust trades
  (< $10, mostly MEV/bot noise), 7–11k outside 3× of the 7-day median, ~500
  MAD outliers and ~500–650 outsized trades are dropped from ~170–250k decoded
  swaps. The 3× median band also drops genuine new-token pumps, which is
  Dune's behaviour too. Such tokens price from close spot instead.
- **Drained pools.** On 2026-10-25 the Curve sUSD pool held 21B sUSD against
  ~1,950 each of DAI/USDC/USDT and quoted 1 USDC = 5.4M sUSD. Before the fix it
  set USDC's DEX price to $1.97M with "$11.5B" of liquidity. Two rules address
  this:
  - pool depth is the smaller side, valued at the base token's own price
    when it has one;
  - stableswap coins below 0.5% of the pool are treated as drained.
- **Oracle-only anchors.** sUSD has a Chainlink-derived price ($0.37) but no
  pool above the floor. It now scores 0.60 instead of 1.0, recorded as
  `factors.oracleOnly` (it was 1.0 with $0 liquidity in an earlier run).
- **Read-set growth.** An early TVL estimate scaled a single priced leg, which
  let pools of mispriced tokens stay in the daily read set: it grew from 16k
  to 35k pools in two days. TVL is now n × the smallest confident leg; the set
  is stable at ~16–25k pools per day in 2026.

## 4. Cost

### Measured

| | 2021-05 | 2024-06 | 2026-11 |
|---|---:|---:|---:|
| `eth_getLogs` per day | 55 | 66 | 45 |
| `eth_call` per day (multicall aggregates and their splits) | 40 | 113 | 185 |
| Header reads per day (close block search) | 7.5 | 5.5 | 5.3 |
| Reads packed into Multicall per day | 9.5k | 27.8k | 45.8k |
| Pools read per day (active set) | 6.9k | 16.6k | 20.8k |
| Rows per day: hourly bars / pool states / prices | 29.8k / 6.9k / 2.5k | 38.2k / 16.6k / 4.2k | 26.8k / 20.8k / 1.5k |
| Storage per day (rows × measured bytes per row incl. indexes) | 22.7 MB | 33.9 MB | 27.5 MB |
| **Storage per month** | **0.69 GB** | **1.03 GB** | **0.84 GB** |

- Bytes per row: hourly bars 584, pool states 520, daily prices 711.
- Discovery, once: 333 RPC requests and 5.2 minutes for 615k pools (529k of
  them Uniswap v2); the `pools` table is 301 MB including the GIN token index.
- Before Multicall2 (blocks < 12,336,033), the first implementation fell back
  to plain `eth_call` and took 6,419–8,071 requests per day for 24–28 April 2021.
  Multicall1 with bisection brings those days to 78–89.
- One endpoint-cooldown episode occurred across all runs (~1 minute, recovered
  by backoff). There were no 429s and no failed days. DeFiLlama validation used
  64 `/batchHistorical` requests per fresh window, with none failing.

Wall clock is the sum of a day's stages: about 55–75 s per day with three
windows running in parallel against one endpoint and one local Postgres. A
37-day window takes 35–47 minutes.

### Extrapolated: mainnet 2021-01-01 → 2026-11-30 (2,160 days)

| | Estimate | Basis |
|---|---|---|
| RPC requests | ~370k (+333 discovery) | 100–235 per day by era, measured above |
| Logs transferred | ~530M (~0.4–0.5 TB of JSON) | ~245k per day |
| Wall clock | ~40 h single process; ~13–15 h as 3 parallel windows | 65 s per day; each window adds 7 warmup days |
| Storage | ~60 GB | 0.7–1.0 GB per month |

None of this hit a provider limit, so the full mainnet backfill is practical
on the current RPC. It has not been run yet; it is a 13–15 hour job that needs a
decision about where the ~60 GB should live. The provider bill depends on how
the plan prices `eth_getLogs` by response size; the log volume, not the
request count, is the number to check against it.

### Extrapolated: other chains

Measured by counting one hour of swap logs (2026-11-15 12:00–13:00 UTC) per
chain over v2/Solidly, v3 (including Slipstream/Algebra, which share the v3
topic), v4, Curve and Balancer topics. One hour is a rough sample, so treat
these as ±2×. Per-day cost scales the mainnet November figures by log volume:
20 header requests plus 211 × logs/210k.

| Chain | Swap logs / hour | Mix (largest families) | Est. requests / day | Est. wall / day | Storage / month |
|---|---:|---|---:|---:|---:|
| Ethereum (same hour) | 11,203 | v3 41%, v4 39%, v2 15% | 236 (measured, no v4) | 64 s | 0.84 GB |
| Base | 56,187 | v3 74%, v4 19%, v2 3%, Solidly 3% | ~1,380 | ~7 min | ~5.4 GB |
| Arbitrum | 14,493 | v3 74%, v4 19%, v2 5% | ~370 | ~1.7 min | ~1.4 GB |
| Polygon | 14,171 | v2 58%, v3 33%, v4 7% | ~360 | ~1.7 min | ~1.4 GB |
| Optimism | 10,864 | v3 69%, v4 14%, v2 7%, Solidly 5% | ~280 | ~1.3 min | ~1.0 GB |
| Gnosis | 3,811 | v2 46%, v3 35%, Balancer 15% | ~110 | ~25 s | ~0.4 GB |
| Berachain | 997 | v3 81%, v2 13% | ~45 | ~10 s | ~0.1 GB |
| Sonic | 909 | v3 85%, Balancer 9% | ~40 | ~10 s | ~0.1 GB |
| Fantom | 351 | v2 100% | ~30 | ~5 s | < 0.1 GB |
| Katana | 159 | v3 100% | ~25 | ~5 s | < 0.1 GB |

Backfilling all nine chains from their DEX launch dates comes to roughly 4M
requests, ~3.5B logs and ~450 GB with the current storage layout. That
assumes today's volumes over the whole history, so it is an upper bound;
earlier years traded less. Base is ~45% of the logs and of the storage. The adapters that matter are
Uniswap v4 (19% of swaps on Base and Arbitrum, 39% on mainnet) and the Solidly
family (Velodrome/Aerodrome). Slipstream and Algebra pools already decode as
v3 events, but they need their own factories and state reads.

## 5. Recommendations for milestone 2

1. **Uniswap v4 on mainnet first.** v4 is 39% of mainnet swap events in
   November 2026 and is excluded today. Pools trading only on v4 are
   invisible. It is one decoder: PoolManager `Initialize` for discovery,
   `Swap` keyed by pool id, and StateView `getSlot0`/`getLiquidity` for state.
   Hook pools need a policy (e.g. skip dynamic-fee or custom-curve hooks at
   first).
2. **Shrink storage before going multi-chain.**
   - Integer surrogate keys for tokens and pools (rows are 520–711 bytes,
     mostly repeated 42-character addresses), expected 3–4× smaller.
   - Write `pool_states` only when the state hash changes.
   - Optionally, daily rather than hourly bars for pools below the floor.
3. **Run the full mainnet backfill** (~13–15 h, ~370k requests, ~60 GB, or
   ~15–20 GB after step 2) as parallel windows. Repeat the validation on months
   with targets: Sep 2021 – 2023 for the forex assets.
4. **Plug into repair as a historical source.** Add an adapter over
   `dex.daily_prices` that returns a price only at confidence ≥ 0.5 (≥ 0.8 for
   finalization). Place it after DeFiLlama/Chainlink and before
   LiveCoinWatch, with a new `SOURCE_PRIORITY` entry. `block`, `source_pools`
   and `details.factors` give each row its evidence.
5. **Calibration follow-ups.**
   - The propagation threshold (yPRISMA).
   - BAL/FXS ~1% deviations (Balancer weighted spot).
   - Whether the 3× median band should exempt tokens younger than 7 days.
   - Balancer stable/composable pools have no close spot today; a
     `queryBatchSwap` probe would add one.
6. **Then Base, Arbitrum, Optimism and Polygon:** Solidly (Velodrome/Aerodrome
   v2) and Slipstream decoders, plus factory entries. The chain configs are
   one entry each.
