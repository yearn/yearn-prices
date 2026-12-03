# DEX price indexer: final report

This report covers the DEX price indexer built in milestones 1–5 (#115–#118 and
this PR). The indexer reads swaps and pool state from each chain's DEXes and
writes a daily close per token with a confidence score.

The numbers come from `bun run indexer report` (`docs/indexer/report-data.json`)
and the read-only replays of milestone 4 (`docs/indexer/milestone-4.md`).

**Milestone 5 is partial.** Only 2 of the 11 indexed chains have full history:
Fantom and Sonic, both on dRPC. Mainnet has 37 days and the other eight chains
have 7-day test windows, because their only RPC is the live Worker's Tenderly
key. The conclusions below are limited by that.

## Recommendation

**Do not switch the indexer on as a default source yet.** Merge it as the
opt-in `dex-indexer` source it is today, and use it for targeted repairs.

- **It is accurate where it is confident.** On every chain, prices at
  confidence ≥ 0.8 are within 1% of DeFiLlama on 97–100% of sampled token-days.
  Anchors' DEX-only prices are within about 0.1% of Chainlink.
- **It barely moves the open repair queue.** The read-only replay found no
  additional priceable row in any recent window, on every chain. Its only gain
  was on Fantom before July 2023: 42 rows, which leaves every Fantom row of that
  period priced.
- **The rows still open are mostly not DEX-traded tokens.** They are vault
  shares, LP tokens and wrappers whose adapter fails, or rows dated before
  their chain existed. A DEX indexer cannot price either.
- **The decisive test was not possible.** The queue is concentrated on mainnet
  in 2024–2025: 101,652 of 222,481 rows. Mainnet history was not backfilled,
  because the only mainnet RPC is the live Worker's Tenderly key. The ceiling
  there looks low too: of the 135 mainnet tokens still unpriced in the replay
  sample, only 33 trade in any indexed pool.

Running a 2024–2025 mainnet backfill on a dedicated RPC key would settle the
question. At about 200 requests a day, it costs about 0.15–0.2M requests. Do
it only if the 2024–2025 mainnet rows matter enough.

## What was indexed

| Chain | Days indexed | Range | RPC | Scope |
|---|---:|---|---|---|
| Fantom (250) | 2,160 | 2021-01-01 → 2026-11-30 | dRPC | Full history |
| Sonic (146) | 713 | 2024-12-18 → 2026-11-30 | dRPC | Full history (chain launched December 2024) |
| Ethereum (1) | 37 | 2026-10-25 → 2026-11-30 | Tenderly | Milestone 1–2 window |
| Optimism, Base, Arbitrum, Polygon, Gnosis, Berachain, Katana, Robinhood | 7 each | 2026-11-24 → 2026-11-30 | Tenderly | Milestone 3 test windows |
| HyperEVM (999) | – | – | Chainstack | Not indexed: the RPC key returns 401 |

Only Sonic and Fantom have full histories. The coordinator allowed full
backfills on dRPC but not on the live Worker's Tenderly key beyond short test
windows. Later in the run, `*.gateway.tenderly.co` also started resolving to
`0.0.0.0` on this machine (an upstream DNS block), so no further Tenderly work
was possible.

## Per chain

"Confident" means confidence ≥ 0.5, the source's default threshold. Accuracy is
sampled every 7th indexed day: the 30 deepest DEX-priced tokens plus every
anchor. It is the share within 1% of DeFiLlama and the median absolute error,
measured on the sampled days.

| Chain | Tokens priced / confident per day (Nov 2026) | ≥ 0.8 within 1% (median) | 0.5–0.8 within 1% (median) | Open queue rows on indexed days: priced / confident by the indexer | Replay gain | RPC per day | Wall per day | Storage per month |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Ethereum | 1,638 / 168 | 100% (0.07%) | 96% (0.10%) | 815 / 374 of 17,162 | 0 (1,500 sampled) | 198 | 68 s | 115 MB |
| Base | 482 / 40 | 100% (0.10%) | 98% (0.16%) | 160 / 64 of 826 | 0 | 576 | 309 s | 63 MB |
| Robinhood | 123 / 21 | 100% (0.08%) | 81% (0.32%) | 6 / 6 of 13 | 0 | 395 | 343 s | 26 MB |
| Polygon | 102 / 15 | 100% (0.04%) | 100% (0.28%) | 24 / 24 of 348 | 0 | 179 | 77 s | 18 MB |
| Arbitrum | 87 / 14 | 100% (0.02%) | 88% (0.13%) | 43 / 35 of 599 | 0 | 78 | 51 s | 12 MB |
| Optimism | 30 / 9 | 100% (0.06%) | 100% (0.06%) | 42 / 39 of 997 | 0 | 78 | 43 s | 6 MB |
| Sonic | 10 / 5 (peak 57 / 12 in H1 2025) | 100% (0.09%) | 85% (0.30%) | 42 / 42 of 267 | 0 | 27 | 16 s | 10 MB |
| Fantom | 0 / 0 (peak 182 / 29 in H1 2022) | 97% (0.18%) | 91% (0.26%) | 18 / 2 of 8,888 | **42** (pre-2023-07) | 21 | 4 s | 7 MB |
| Gnosis | 10 / 5 | 100% (0.11%) | – | 0 of 53 | 0 | 45 | 17 s | 1 MB |
| Berachain | 9 / 4 | 100% (0.13%) | – | 10 / 6 of 46 | 0 | 16 | 9 s | 1 MB |
| Katana | 9 / 6 | 100% (0.12%) | – | 28 / 22 of 172 | 0 | 20 | 9 s | 0.6 MB |

Notes on the columns:
- **Priced by the indexer** counts rows that have an indexer close on their day.
  Most of those rows are already priced by DeFiLlama or an adapter, which is
  why the replay gain is zero.
- **Sonic and Fantom storage per month** is averaged over their full history.

### Accuracy by confidence band

Sampled token-days; within 1% of the reference (median absolute error).

| Chain | Reference | ≥ 0.8 | 0.5 – 0.8 | 0.3 – 0.5 | < 0.3 |
|---|---|---:|---:|---:|---:|
| Fantom | DeFiLlama | 97% of 90 (0.18%) | 91% of 468 (0.26%) | 81% of 768 (0.34%) | 57% of 227 (0.74%) |
| Fantom | CoinGecko | 97% of 621 (0.12%) | 95% of 113 (0.15%) | 62% of 21 (0.43%) | 45% of 11 (1.12%) |
| Sonic | DeFiLlama | 100% of 457 (0.09%) | 85% of 264 (0.30%) | 66% of 624 (0.63%) | 55% of 669 (0.81%) |
| Sonic | CoinGecko | 100% of 97 (0.08%) | 1 of 2 | – | – |
| Ethereum | DeFiLlama | 100% of 161 (0.07%) | 96% of 28 (0.10%) | 3 of 4 | – |
| Base | DeFiLlama | 100% of 38 (0.10%) | 98% of 108 (0.16%) | 97% of 58 (0.13%) | 100% of 11 (0.16%) |
| Polygon | DeFiLlama | 100% of 49 (0.04%) | 100% of 52 (0.28%) | 83% of 88 (0.23%) | 4 of 5 |
| Arbitrum | DeFiLlama | 100% of 42 (0.02%) | 88% of 52 (0.13%) | 90% of 105 (0.18%) | 67% of 15 (0.41%) |
| Optimism | DeFiLlama | 100% of 41 (0.06%) | 100% of 11 (0.06%) | 95% of 60 (0.18%) | 88% of 80 (0.27%) |
| Robinhood | DeFiLlama | 100% of 14 (0.08%) | 81% of 108 (0.32%) | 87% of 71 (0.31%) | 3 of 7 |

Notes on the sample:
- **CoinGecko** covers each chain's wrapped native token plus the repository's
  `coingecko:` aliases, read through DeFiLlama's batched endpoint. On the
  windowed chains that is only the native token at ≥ 0.8, which is 100% within
  1% everywhere.
- **Chainlink:** each anchor's DEX-only price against its feed has a median
  error of 0.04–0.13% on every chain with native feeds. Fantom and Berachain
  have no native feeds. There, the bridged anchors' DEX-only price agrees with
  mainnet Chainlink to a median of 0.08–0.10% while the bridge holds.
- **Gross disagreements** (more than 10× apart) are excluded from the bands.
  - **Fantom, 35, all one token:** SPA, at about $24 on the DEX against $1.00 on
    DeFiLlama. Spartacus SPA was an OHM fork, not a stablecoin, so DeFiLlama's
    value looks wrong; this was not verified further.
  - **Mainnet, 3:** one is wUSDM, where DeFiLlama has $0.00000001. The other two
    are indexer errors on sPENDLE (see "Known pricing defects").
  - **Sonic, 1:** an indexer error on LBTC.

### Known pricing defects (below the threshold)

Two indexer errors turned up in the sample. In both, the confidence score kept
the bad price below 0.5, so the `dex-indexer` source never serves it:

- **sPENDLE (mainnet)** is priced at $150–235 against about $1.3. Its only
  pools are Uniswap v4 PENDLE/sPENDLE pools with a fee set to about 99.4%
  (`fee_ppm` 991,770 and 993,670). Inside such a fee band, spot price means
  nothing. Confidence is 0.21–0.25.
  - Fix: exclude pools whose fee is above 10% as price evidence, as custom-curve
    hooks already are. This is not done yet, because mainnet could not be
    re-run to confirm it.
- **LBTC (Sonic)** has 71 of its 84 closes outside $20k–200k, up to about 40×
  too high. They come from a single Beets (Balancer v2) LBTC/scBTC pool.
  Confidence is below 0.3 on every implausible day.
  - Fix: needs a closer look at that pool's spot-price math.

**Reading the bands:**
- **≥ 0.8** is reliable everywhere.
- **0.5–0.8** is within 1% on 81–100% of token-days. The weak spots are
  Robinhood and Sonic, where launchpad tokens with thin, fast-moving pools
  dominate.
- **Below 0.5** should not be used as a leg price. That is why 0.5 is the
  source's default threshold.

### Coverage over time (full histories)

| Half-year | Fantom priced / confident per day | Sonic priced / confident per day |
|---|---:|---:|
| 2021 H1 | 14 / 3 | – |
| 2021 H2 | 76 / 12 | – |
| 2022 H1 | 182 / 29 | – |
| 2022 H2 | 119 / 16 | – |
| 2023 H1 | 108 / 14 | – |
| 2023 H2 | 3 / 0 | – |
| 2024 H1 – 2026 H2 | 0 / 0 | 6 / 1 (Dec 2024) → 57 / 12 (2025 H1) → 41 / 9 → 14 / 5 → 11 / 5 |

Fantom drops to zero on 2023-07-06. All of its anchors were Multichain-bridged
tokens, and they stopped tracking mainnet when Multichain's bridge was drained.
The indexer now ends those anchors on that date instead of pricing depegged
tokens at $1 (see "Bugs found in validation"). Sonic's coverage follows its DEX
liquidity, which peaked in early 2025.

## The 51 blocked assets

The 51 assets come from `docs/historical-pricing/coverage-snapshot.md`, which
leaves out pools and wrappers blocked only by an underlying. They are therefore
mostly base tokens: synths, Iron Bank currencies, lockers, BTC wrappers and
small stablecoins.

### Open targets

`blocked-asset-targets.json` holds 2,083 open targets (asset-days). Only 14 of
the 51 assets have any:

| Asset | Chain | Open targets |
|---|---|---:|
| sBTC | Ethereum | 1,276 |
| yPRISMA | Ethereum | 248 |
| Bridged WETH `0x7ceb…f619` | Polygon | 242 |
| USDaf | Ethereum | 72 |
| HBTC | Ethereum | 55 |
| Surge USDf-aGHO | Ethereum | 52 |
| yCRV | Ethereum | 31 |
| pxETH | Ethereum | 23 |
| sUSD | Ethereum | 23 |
| mUSD | Ethereum | 22 |
| sdYFI | Ethereum | 19 |
| upYFI | Ethereum | 9 |
| JPEG | Ethereum | 8 |
| dYFI | Ethereum | 3 |
| **Total** | | **2,083** |

sBTC's 1,276 targets by year: 2021: 241, 2022: 237, 2023: 257, 2024: 62,
2025: 323, 2026: 156.

### What the indexer prices

Only 244 of the 2,083 targets fall on days the local database has indexed:

- **Mainnet:** 240 targets on indexed days. The indexer prices 61, and 26 at
  confidence ≥ 0.5. Those 26 cover 2 assets.
- **Polygon:** 4 targets on indexed days, all priced at ≥ 0.5 (1 asset).

So the indexer prices **3 of the 51 assets** at ≥ 0.5 on the days it has.
**The other 1,839 targets fall on days that are not indexed**, so that figure
says little about the rest.

Milestone 1 also indexed mainnet windows that the current database no longer
holds; milestone 2 rebuilt the schema. They show how the main asset fares:
sBTC was priced at ≥ 0.5 on

- 31 of 31 targets in May 2021;
- 10 of 11 in June 2024;
- 0 of 17 in November 2026, where its pools had thinned to about $124k.

`docs/indexer/validation.md` covers each asset.

## The full open repair queue (222,481 rows)

| Chain | Open rows | Before the chain's first block | On indexed days | Indexer close ≥ 0.5 | Gained in the replay |
|---|---:|---:|---:|---:|---:|
| Ethereum | 155,802 | 0 | 17,162 | 374 | 0 (of 1,500 sampled) |
| Base | 28,191 | 9,834 | 826 | 64 | 0 |
| Optimism | 12,297 | 0 | 997 | 39 | 0 |
| Fantom | 8,888 | 0 | 8,888 | 2 | 42 |
| Arbitrum | 8,831 | 0 | 599 | 35 | 0 |
| Polygon | 3,812 | 0 | 348 | 24 | 0 |
| Sonic | 2,749 | 2,448 | 267 | 42 | 0 |
| Katana | 1,046 | n/a | 172 | 22 | 0 |
| Gnosis | 678 | 0 | 53 | 0 | 0 |
| Berachain | 138 | 0 | 46 | 6 | 0 |
| Robinhood | 38 | n/a | 13 | 6 | 0 |
| HyperEVM | 11 | – | – | – | – |

- **Indexer close ≥ 0.5** counts rows whose own token has a confident close.
- **Gained in the replay** comes from the with/without replay. It also counts
  rows the indexer prices as a leg, for example fBEETS through WFTM.

## What still cannot be priced, and why

1. **Tokens no DEX lists.** Vault shares, LP tokens, wrappers and
   receipt tokens make up most of the queue. They need their on-chain adapters
   (share rate, reserves, oracle), and those adapters are what fail: execution
   errors, unsupported contracts, missing underlying prices. The indexer helps
   only when the missing input is a DEX-traded underlying, as with fBEETS
   through WFTM.
2. **Rows before their chain existed.** 9,834 on Base and 2,448 on Sonic,
   including 2021 rows on chains launched in 2023–2024. These look like queue
   generation artefacts and should be closed rather than repaired.
3. **Fantom after 2023-07-06.** There is no trustworthy dollar anchor. The
   service has no Chainlink feeds for Fantom, and the Multichain-bridged majors
   depegged. Later bridged stablecoins (LayerZero, Axelar) could become anchors
   once their addresses are verified and cited. That was not done here.
4. **Thin or launchpad tokens.** They are priced, but below 0.5 confidence:
   single small pools and fast-moving prices.
5. **Chains and periods the indexer cannot reach:**
   - **HyperEVM:** the RPC key returns 401.
   - **Katana:** its RPC serves logs only from 2026-08-19.
   - **Pre-Bedrock Optimism and pre-Nitro Arbitrum:** the RPCs serve no state,
     so those chains start at blocks 105,235,063 and 22,207,817.
   - **The Tenderly chains' history:** not backfilled; see above.

## Cost

### RPC, wall time and storage, as run

| | Requests | Wall | Stored |
|---|---:|---:|---:|
| Fantom, 2,160 days | 120k for the stored days (more with restarts, not logged per run) | 19.0 h | 515 MB |
| Sonic, 713 days | 40k | 7.0 h | 242 MB |
| Ethereum, 37 days | 7.4k | 0.7 h | 141 MB |
| Eight windowed chains, 7 days each | 9.7k | 1.6 h | 30 MB |
| Discovery (one-time), all chains | about 9.5k (Base alone 3.7k over 7.8 h) | about 9.2 h | 16.2 GB (`pools` 11 GB + `tokens` 4.2 GB) |

- **Local database:** 16 GB in total, against the 250 GB cap.
- **One-time directory tables:** these dominate storage. Base alone holds
  20.6M pools (15.6M Uniswap v4) and 15.2 GB.
- **dRPC:** the Fantom and Sonic work used at least 160k requests: about 3.2M
  compute units at dRPC's flat 20 CU per request, plus restarts. That is well
  inside dRPC's free tier of 50M CU a month.

### Daily incremental cost, all eleven chains

| | Per day | Per month |
|---|---:|---:|
| RPC requests | about 1,630 (Base 576, Robinhood 395, Ethereum 198, Polygon 179) | about 49k |
| Wall time | about 16 min (sequential) | |
| Storage | | about 0.26 GB |

Notes:
- **On Tenderly's unit pricing** (`eth_call` and `eth_getLogs` at a few TU
  each), about 49k requests a month is roughly 0.2M TU.
- **On dRPC,** about 49k requests a month is about 1M CU, inside the free tier.
- **Full backfill projection for the Tenderly chains:** milestone 5 projected
  about 4.1M requests from 2021 to today across all of them. The 2024–2025
  mainnet window alone is about 0.15–0.2M. Storage would add about 7 GB for mainnet
  and about 7 GB for the other chains, well inside the cap.

## Running it in production

**Where it runs:**
- **Not in the Worker.** A day processes up to 2M logs and needs Postgres, so
  it fails both the Worker's CPU and time limits and its request model.
- **Run it as a scheduled daily job:** a container or a small VM, or a
  scheduled CI job, since about 16 minutes a day fits.
  - It runs `bun run indexer run --from <yesterday> --to <yesterday>` per chain.
  - It writes to its own Postgres: the `dex` schema, which the price service
    reads through `INDEXER_DATABASE_URL`.
  - First size: about 20 GB, almost all of it Base's pool directory, growing
    by about 3 GB a year.
- **Its own RPC keys.** Set `INDEXER_RPC_URL_<id>` per chain so the indexer
  never shares the live Worker's quota. Runs longer than 14 days on a shared
  key are already refused without `--allow-shared-rpc`.
- **Discovery** runs incrementally from each factory's checkpoint as part of
  the daily run.
- **Fantom stays off** until it has a verified post-2023 anchor.
- **Serving.** The price service reads the closes only through the opt-in
  `dex-indexer` source: `repair:historical --dex-indexer`, minimum confidence
  0.5. It stays out of the live request path.

**Monitoring:**
- **Lag:** each chain's last completed day versus today. Alert at more than 2
  days.
- **Day failures and RPC errors:** the run exits non-zero. Retries, splits and
  cooldowns are logged per day in `dex.days.stats.rpc`.
- **Anchor health:** `stats.rejectedAnchors` and `stats.anchors` per day.
  Alert when a chain loses an anchor, or when an anchor's DEX-only price drifts
  more than 2% from its feed. That is the signal that caught the Fantom depeg.
- **Coverage:** `stats.pricedTokens` and `stats.confidentTokens`. Alert on a
  drop of more than 50% day over day.
- **Weekly sample against DeFiLlama:** `bun run indexer validate` on the last
  7 days, with an alert if the ≥ 0.8 band falls below 95% within 1%.

## Bugs found in validation

- **Fantom's Multichain anchors** (milestone 3, `b0fba37`). Bridged anchors
  priced Multichain USDC, fUSDT, DAI, WETH and WBTC at mainnet prices after the
  bridge was drained. The tokens had depegged by 20–105%. The anchors
  corroborated each other, so USDC kept confidence 0.8. The first replay
  counted 287 wrong gains from this. Bridged anchors now take an end date.
- **Curve registry creation blocks** (milestone 3). Registry pools were hidden
  before their registration: Fantom's 2pool and mainnet registry pools before
  April 2021.
- **Uniswap v4 depth** (milestone 2). A ±10% liquidity band overstated tightly
  concentrated pools by orders of magnitude. Depth now walks the initialized
  ticks.
- **RPC robustness** (milestones 3 and 5). Unretried timeouts and empty
  JSON-RPC bodies crashed long runs. Both are now retried.

## Limits of this report

- **Mainnet** has 37 days of history, and its replay was a 1,500-row sample of
  the 17,162 rows in that window.
- **Each Tenderly chain** has 7 days. Their accuracy and coverage reflect late
  November 2026 only.
- **HyperEVM** is excluded (401). **Katana** history starts at 2026-08-19 (its
  RPC's log index).
- **The tests outside the indexer:** 32 fail on this machine, the same on the
  milestone 2 tip, which is green in CI. CI is the reference.
