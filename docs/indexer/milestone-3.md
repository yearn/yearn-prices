# Milestone 3: the other chains

Every chain the price service has an `RPC_URL_<id>` for, except HyperEVM, whose
key is rejected. The chains, DEXes, citations and RPC limits are described in
[README.md](README.md#chains-milestone-3) and [chains.md](chains.md).

## Test windows

Each chain was indexed for 2026-11-24 → 2026-11-30 (the first day is warmup)
and validated on 2026-11-25 → 30 against DeFiLlama `/batchHistorical`. The
per-chain reports are in [validation-m3/](validation-m3/). Owner guidance was to
keep the Tenderly-backed chains to short windows until the RPC quota is
confirmed. Sonic and Fantom (dRPC) are running full backfills; see the
milestone 5 report.

| Chain | Tokens priced / ≥ 0.5 per day | Anchors' DEX price vs DeFiLlama (median) | Deepest tokens within 1% of DeFiLlama | Open queue rows in window: priced / ≥ 0.5 | RPC requests per day | Wall per day | Storage per month |
|---|---:|---:|---:|---:|---:|---:|---:|
| Optimism (10) | 31 / 8 | 0.02–0.14% | 92% (133 token-days) | 42 / 39 of 947 | 77 | 39 s | 5 MB |
| Arbitrum (42161) | 95 / 15 | 0.01–0.09% | 85% (355) | 43 / 35 of 563 | 74 | 46 s | 11 MB |
| Polygon (137) | 107 / 16 | 0.02–0.13% | 88% (393) | 24 / 24 of 317 | 170 | 67 s | 16 MB |
| Gnosis (100) | 10 / 5 | 0.03–0.18% | 77% (30) | 0 of 48 | 43 | 18 s | 1 MB |
| Berachain (80094) | 10 / 4 | 0.05–0.23% | 87% (30) | 10 / 6 of 46 | 14 | 11 s | 1 MB |
| Katana (747474) | 9 / 6 | 0.04–0.18% | 100% (18) | 28 / 22 of 170 | 17 | 5 s | 0.4 MB |
| Robinhood (4663) | 130 / 22 | 0.01–0.13% | 75% (454) | 6 / 6 of 12 | 376 | 331 s | 24 MB |
| Base (8453) | 487 / 40 | 0.07–0.11% | 94% (540) | 160 / 64 of 793 | 545 | 296 s | 57 MB |

Notes:

- **Anchors agree everywhere.** The DEX-only price of each chain's anchors
  (native Chainlink feeds and bridged WETH/stables) is within 0.25% of DeFiLlama
  on every chain. WETH closed within about 0.2% of mainnet's price on every
  chain (1,661.58–1,665.85 vs 1,664.43) and WBTC within 0.25%.
- **Few prices clear 0.5 confidence.** The confidence formula is conservative
  for single-pool tokens. A token priced from one $1M pool scores about 0.47:
  liquidity 0.70 × single-candidate 0.75 × spot-only consistency 0.9. The lower
  bands are still accurate on these chains: medians of 0.1–0.6%. Robinhood is the
  exception: its 0.5–0.8 band has a p90 of 3.8%, driven by launchpad tokens with
  thin, fast-moving pools.
- **Late-2026 liquidity is thin.** Only a few dozen to a few hundred pools per
  chain hold the $20k floor. Most swaps are bot dust: Optimism drops about 75% of
  decoded swaps as < $10.
- **Katana** is priced from 2026-08-19, the start of its RPC's log index. Its
  pools were registered lazily from their swaps (32 pools).
- **Gnosis** prices few tokens. Its largest unindexed factory (an unverified
  Uniswap v3 deployment, about 15% of v2/v3 swaps) is excluded, and WETH has no
  pool above the floor against another anchor (confidence 0.6, oracle-only).
- **Base** has the most pools by far: 20.6M, including 15.6M Uniswap v4 pools,
  3.1M v2 pairs and 1.9M v3 pools. Nearly all are launchpad tokens (Clanker,
  Zora and similar). Discovery is a one-time cost: 3,703 requests over 7.8 hours.
  It makes `pools` and `tokens` the largest tables (11.5 GB and 4.4 GB for all
  chains). Only pools that have held the floor are stored day to day: about
  1,000 per day. The rest cost nothing after discovery. Base sees about 1.6M
  swap logs a day, so it is the costliest chain per day after mainnet.
- **Robinhood** discovery found 1.8M pools, almost all launchpad tokens. About
  5.5k are read per day and about 380 are tracked. It is the costliest
  chain per day because its swap volume is high: 1.6M logs a day.

## Bugs found and fixed while validating

- **Curve registry creation blocks.** A Curve registry's `PoolAdded` marks
  registration, not creation, so registry pools were hidden before they were
  registered: Fantom's DAI/USDC 2pool until September 2021, and mainnet's
  main-registry pools before April 2021. Registry pools now record no creation
  block. This bug dates from milestone 1.
- **Shadow (Sonic) was first excluded** for lack of a citation. Its own
  contract-addresses page lists both factories, so it is now indexed.
