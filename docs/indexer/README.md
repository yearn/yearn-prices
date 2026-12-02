# DEX price indexer

An offline Bun job that prices tokens from on-chain DEX activity: daily closes at
23:59:59 UTC with a confidence score, liquidity and volume. It runs as a script,
never inside the Worker, and reads chain data with plain JSON-RPC only:
`eth_getLogs` for events and Multicall `eth_call` for state. No paid indexing
service is involved.

Milestone 1 covers Ethereum mainnet: Uniswap v2, SushiSwap, Uniswap v3, Curve
(main registry, metapool factory, factory v2, crypto factory, stableswap-ng,
tricrypto-ng, twocrypto-ng) and Balancer v2. Milestone 2 adds Uniswap v4 and a
compact storage layout ([milestone 2 results](milestone-2.md)). Milestone 3
adds the other chains the price service serves ([chains and cited sources](chains.md),
[milestone 3 results](milestone-3.md)).

The milestone 1 validation results are in [validation.md](validation.md).

## Running it

```bash
bun run db:up                       # local Postgres + Neon proxy, applies migrations (dex schema included)
doppler run -p yearn-price -c prd -- bun run indexer discover
doppler run -p yearn-price -c prd -- bun run indexer run --from 2026-11-01 --to 2026-11-30 \
  --watchlist docs/indexer/blocked-asset-targets.json
bun run indexer validate --from 2026-11-01 --to 2026-11-30 \
  --targets docs/indexer/blocked-asset-targets.json --queue <open-queue.json> --out docs/indexer/validation-2026-11.json
bun run indexer status
```

Doppler supplies `RPC_URL_1`. It also injects the production `DATABASE_URL`,
which the indexer does not use: it writes only to `INDEXER_DATABASE_URL`, which
defaults to the local docker-compose database. A non-local URL is refused unless
`--allow-remote-db` is passed. Error output has URLs redacted, because RPC URLs
carry API keys.

`run` catches up discovery to the head block first (`--no-discover` skips this),
then processes days in order and skips completed days (`--force` re-runs them).

## Pipeline

```
factory/registry events ──► dex.pools ◄── Curve pool_list(i) + coins(i) (Multicall)
                                  │
per UTC day D:                    ▼
  eth_getLogs(all swap topics, blocks (close[D-1], close[D]])   adaptive range splitting
      └─► decode per family ─► Dune-style filters ─► dex.hourly_bars
  Multicall at close[D]: reserves / slot0+liquidity+balances / Curve balances+get_dy /
      Balancer getPoolTokens+weights for the active pools ──► dex.pool_states
  Multicall at close[D]: Chainlink USD feeds ──► anchors
  breadth-first USD graph over deep pools ──► dex.daily_prices
```

### Discovery

- Uniswap v2 / SushiSwap `PairCreated`, Uniswap v3 `PoolCreated`, Balancer v2
  `PoolRegistered` + `TokensRegistered` (the Vault). Fetched from each factory's
  deployment block, not from 2021-01-01, so pools created earlier (USDC/WETH v2,
  2020 Curve pools) are included. Checkpointed after every log chunk.
- Curve factory events mostly omit the pool address, so Curve sources enumerate
  `pool_count()`/`pool_list(i)` at the head block, then read `coins(i)` with both
  the `uint256` and `int128` index ABIs to detect which the pool uses. Creation
  blocks come from deployment events when they carry the pool or when the event
  count matches `pool_count()`; otherwise `created_block` is null.
- Metapools are linked after discovery: a two-coin pool whose last coin is
  another Curve pool's LP token gets `basePool` and `underlying` in `meta`, so
  `TokenExchangeUnderlying` and `get_dy_underlying` price the meta coin directly
  against the base pool's coins.
- Uniswap v4: `Initialize` events from the PoolManager singleton; pools are
  keyed by their 32-byte id. Native ETH (currency `0x0`) is stored as WETH, so
  an ETH/WETH pool collapses to one token and is never priced. The hook address
  is kept in `meta`; a hook with the `beforeSwapReturnsDelta` or
  `afterSwapReturnsDelta` permission bit can replace the pool's curve, so such
  pools are recorded but their trades and spot are not price evidence.
  Dynamic-fee pools (fee `0x800000`) are used normally.
- Native ETH (`0xEeee…`) is stored as WETH.
- Token `decimals()`/`symbol()` are read lazily, with Multicall, only for
  tokens in pools that trade or are read. 8 of 10 v2 pairs never matter.

### Trades → hourly bars

One `eth_getLogs` query per block range covers every family: `topics[0]` is the
OR of all swap topics, with no address filter. Logs from contracts that are not
discovered pools (other forks reusing the event) are dropped. The range starts
at the previous day's final span, halves on any provider error ("too many
results", response size, timeout) and grows while responses stay under 3k logs.
Rate limits and endpoint cooldowns wait instead of splitting. Logs carry
`blockTimestamp` on our provider, so trades go into exact hourly buckets.

Each trade is oriented to the stored pair (`token < quote` by address) and
filtered per (pool, pair, day):

| Rule | Default | Needs |
|---|---|---|
| dust | notional < $10 | previous day's USD price of either side |
| outsized | notional > 10% of pool TVL | previous close TVL |
| median band | price outside [m/3, 3m], m = median of the previous 7 daily VWAPs (today's median before history exists) | — |
| MAD | robust z-score > 6 (n ≥ 5) | — |

Rules that need a USD value skip a trade whose notional is unknown, rather than
guessing. Bars store filtered volume in both tokens, kept and dropped counts,
last price and last trade block. Raw swaps are not stored.

### Close state

At each day's close block (the last block with timestamp ≤ 23:59:59, found by
interpolation search from the previous close), pools in the active set are
read with Multicall:

- active set: traded today, tracked pools traded in the last 7 days, pools
  holding a watchlist token, and pools whose TVL was above the floor at the
  previous close. Pool TVL is
  n × the smallest leg valued at a confident price, so dust WETH next to a
  mispriced token does not keep a pool alive;
- Uniswap v2: `getReserves`. v3: `slot0`, `liquidity`, both `balanceOf`s (no
  price when in-range liquidity is zero). v4: StateView `getSlot0` and
  `getLiquidity`. A v4 pool holds no tokens of its own (the PoolManager holds
  every pool's), so its depth is the active liquidity's token amounts within
  ±10% of the current price, assuming that liquidity spans the band. Curve: `balances(i)`, `fee()`, then a
  second Multicall with `get_dy` both ways at 0.1% of the pool balance. Their
  geometric mean cancels the fee. Metapools also get `get_dy_underlying`
  (fee-corrected). Balancer: `getPoolTokens`, plus `getNormalizedWeights` for the
  weighted spot. Stable/composable Balancer pools have no closed-form spot here
  and price from trades only.

Multicall3 (`0xcA11…CA11`, mainnet block 14,353,601) is used where deployed,
Multicall2 `tryAggregate(false, …)` (block 12,336,033) before it, and
Multicall1 `aggregate` (block 7,929,876) before that. Plain `eth_call` is used
for blocks older than every configured deployment. Multicall1 reverts as a whole
when any call reverts. Any aggregate that fails as a whole is split in halves
until the failing calls are isolated, so a few reverting reads cost a few extra
calls instead of the whole batch. For comparison, the first April 2021 runs used
plain `eth_call` before Multicall2 and took 6.4k–8.1k calls per day; after
Multicall2 a day takes ~90.

### USD graph

- Anchors: every Chainlink USD feed in `src/sources/chainlink/feeds.ts` (plus
  ETH-quoted feeds × ETH/USD), read at the close block. Answers older than 2 days
  are rejected. Confidence is 0.8 past one day of age.
- Hop n prices a token from pools pairing it with tokens priced at hop n−1,
  where the pool's depth is at least $20k. That is the service's existing
  `MIN_QUOTE_LIQUIDITY_USD`. Depth is the smaller of the two sides in USD (the
  priced side alone when the other balance is unknown). A drained pool holding
  billions of one coin and dust of the other is shallow whichever side is
  priced. Rate: close spot when available, else the day's filtered VWAP.
- Curve stableswap coins below 0.5% of the pool's unit balance are treated as
  drained, and their pairs are not price evidence. On 2026-10-25 the sUSD pool
  held 21B sUSD against ~1,950 each of DAI/USDC/USDT and quoted USDC at 5.4M sUSD.
- Candidates more than 5% from the depth-weighted median are dropped. The
  rest are averaged, weighted by depth.
- A token below confidence 0.4 is emitted but does not price further tokens.
  Max 4 hops.
- Anchors keep the Chainlink price, and also get a DEX-only price from pools
  against other anchors (`dex_price`). This is computed before propagation. An
  anchor's confidence is the feed's (1, or 0.8 past a day of age) times its DEX
  corroboration:
  - × 0.6 when no pool above the floor backs it (oracle-only, liquidity 0);
  - × 0.8 when the DEX price is more than 2% from the feed;
  - × 0.5 when it is more than 10% away.

  sUSD in late 2026 is the case this catches. Its Chainlink-derived price is
  $0.37, while its only deep Curve pool is drained.

### Confidence

Confidence is a product of factors, each stored in `details.factors`:

| Factor | Range |
|---|---|
| liquidity: summed pool depth on a log scale, $20k → 0.3, $20M → 1 | 0.3–1 |
| hops from an anchor | 1, 0.9, 0.8, 0.65, 0.5 |
| cross-pool agreement (dispersion and kept weight); a single pool scores 0.75 | 0.6–1 |
| freshness: traded today 1, state changed 0.85, stale 0.5 | 0.5–1 |
| close spot vs VWAP gap (0.9 when only one exists) | 0.5–1 |
| sqrt of the parent tokens' confidence | 0–1 |

## Chains (milestone 3)

| Chain | DEXes indexed | Anchors | v2/v3 swap coverage* |
|---|---|---|---:|
| Ethereum (1) | Uniswap v2/v3/v4, SushiSwap, Curve, Balancer v2 | Chainlink | – |
| Optimism (10) | Uniswap v2/v3/v4, Velodrome v2 + Slipstream, Sushi v3, Solidly v3, Curve, Balancer v2/v3 | Chainlink, bridged WETH/USDC | 89% |
| Base (8453) | Uniswap v2/v3/v4, Aerodrome v2 + Slipstream, Sushi v3, Solidly v3, Curve, Balancer v2/v3 | Chainlink, bridged WETH/USDC | 96% |
| Arbitrum (42161) | Uniswap v2/v3/v4, Camelot v2/v3, Sushi v2/v3, Slipstream CL, Solidly v3, Curve, Balancer v2/v3 | Chainlink, bridged WETH/USDC | 96% |
| Polygon (137) | Uniswap v2/v3/v4, QuickSwap v2/v3, Sushi v2/v3, Curve, Balancer v2 | Chainlink, bridged WETH/USDC | 98% |
| Fantom (250) | SpookySwap, Equalizer, Wigoswap, SushiSwap, Beethoven X, Curve | bridged only (Multichain USDC/fUSDT/DAI/WETH/WBTC) | 61% |
| Sonic (146) | Shadow (CL + legacy), Equalizer v2/v3, Beets v2/v3 | Chainlink, bridged WETH/USDC | 47% |
| Gnosis (100) | Honeyswap, Swapr v2/v3, Sushi v2/v3, Curve, Balancer v2/v3 | Chainlink, bridged WXDAI/USDC/WETH | 79% |
| Berachain (80094) | Kodiak v2/v3, BEX | bridged only (WETH/USDC.e/WBTC/USDT0) | 94% |
| Katana (747474) | Katana Swap v2/v3 | Chainlink, bridged vbETH/vbUSDC | 100% (from 2026-08-19) |
| Robinhood (4663) | Uniswap v2/v3/v4, Slipstream CL, Ramses v3, Kodiak v2/v3 | Chainlink, bridged WETH/USDC | 96% |

\* Share of Uniswap-v2/Solidly/v3-style swap events in one sampled hour
(2026-11-15 12:00 UTC) whose pool's `factory()` is an indexed source. v4,
Curve and Balancer swaps come from singletons or registries and are fully
covered. The excluded share is mostly factories with neither an official listing
nor verified source:
- Fantom: about 36% across three unverified factories;
- Gnosis: about 15% on an unverified Uniswap v3 factory;
- Sonic: 37% on an unidentified, unverified factory (`0xcb24…7a9d`);
- Optimism: about 7% from pools that do not expose `factory()`.

Sonic's Shadow factories come from Shadow's own contract-addresses page.

**Citations.** Every source has one in [chains.md](chains.md): official docs
or the project's GitHub where they list the address, otherwise the verified
source on Sourcify (18 sources, mostly newer Slipstream factories that their
READMEs do not list yet). SpookySwap's factory has only a secondary citation:
its docs return HTTP 402 and the contract is unverified.

**Anchors.**
- Chainlink USD feeds per chain come from the service's `feeds.ts`.
- Where no native feed answers (Fantom and Berachain always, other chains
  before their feeds existed), canonical bridged WETH, stables and WBTC take the
  mainnet Chainlink price at the same close, at 0.8× confidence (method
  `bridged`). They are subject to the same DEX-corroboration factor as native
  anchors. A depegged bridge (Fantom's Multichain assets after July 2023) is
  caught only if pools against an independent anchor disagree. On Fantom no
  independent anchor exists, so post-July-2023 Fantom prices should be read
  with that in mind.

**RPC limits found:**
- The Katana RPC's `eth_getLogs` returns nothing before about block 40.39M
  (2026-08-19), although receipts exist. Katana is indexed from then on, and
  `lazyDiscovery` registers pools created earlier from their swap logs, after
  checking `factory()` against the allowlist.
- Optimism is served from Bedrock (block 105,235,063) and Arbitrum from Nitro
  (block 22,207,817), via `firstServedBlock`.
- HyperEVM (999) is not indexed: its configured RPC rejects requests (HTTP 401,
  invalid access token). The live service cannot use it either.

**Multicall before Multicall3.** Chains other than mainnet fall back to
deployless Multicall3: its creation code runs inside an `eth_call`, so one
request still carries a batch at blocks before Multicall3 was deployed (Arbitrum,
Polygon, Fantom and Gnosis before March 2022).

**Dedicated RPC.** The indexer reads `INDEXER_RPC_URL_<chainId>` when set,
so a backfill can use a key separate from the live Worker's. Without it,
`run` refuses more than 14 days on the shared `RPC_URL_<chainId>` unless
`--allow-shared-rpc` is passed.

## Tables (`dex` schema)

Milestone 2 layout (migration `drizzle/0006_dex_compact_storage.sql`, which
rebuilds the schema; it held no production data):

| Table | Key | Contents |
|---|---|---|
| `tokens` | id (unique chain, address) | symbol, decimals, whether metadata has been read |
| `pools` | id (unique chain, pool key) | source, kind, token ids `int[]`, fee, created block, decoder meta, `tracked_from_day` |
| `checkpoints` | chain, stage | discovery block per source; last completed day |
| `days` | chain, day | close block, first block, run stats (RPC calls by method, logs, timings) |
| `hourly_bars` | pool, token, quote, hour | filtered volume (`real`), counts, last price; hour = hours since epoch |
| `pool_days` | pool, day | depth and state hash of every tracked pool read at a close |
| `pool_states` | pool, day | balances `real[]` and spot `[token, quote, price]` triples, written only when the state hash changes |
| `daily_prices` | token, day | price, confidence, liquidity, volume, method, hops, candidates, source pool ids, DEX-only price for anchors, confidence factors `real[]` |

What keeps it small:

- Integer ids for tokens and pools instead of repeated 42–66 character keys.
- `real` (4-byte) volumes, balances and confidence; prices stay `double`.
- Full pool state is written only when it changes; the next day reads depth and
  state hash from `pool_days`, which keeps parallel backfill windows independent.
- **Tracking:** a pool's bars and states are stored only from the first day it
  holds the liquidity floor (`pools.tracked_from_day`, the earliest such day).
  Pools that never do (most v2/v4 pools of short-lived tokens) are still read
  and priced in memory on the days they trade, but leave nothing behind.
- Confidence factors are a fixed-order `real[]` (see `CONFIDENCE_FACTORS` in
  `pricing/quality.ts`; NaN when a factor does not apply) instead of JSON.

Every write is an upsert, or a delete-then-insert scoped to one day, so
re-running any stage is idempotent.

## Adding a chain or a DEX

- A DEX that reuses a family (a Uniswap v2/v3 fork, another Curve factory, a
  Balancer v2 deployment) is one `DexSource` entry in `src/indexer/config.ts`.
- A new family is one `DexDecoder` in `src/indexer/dex/` (discovery, swap
  topics and decoding, state calls) plus a case in `dex/index.ts`. The v2
  decoder already reads Solidly-family pairs (Velodrome/Aerodrome v2,
  Equalizer: `PairCreated`/`PoolCreated` with a `stable` flag, stable pairs
  priced with `getAmountOut` both ways). The v3 decoder reads Slipstream and
  Algebra creation events and Algebra's `globalState()` (`v3State` on the
  source).
- A chain is one `IndexerChainConfig` entry: wrapped native, Multicall
  deployments with their first block, sources, and the Chainlink feeds already
  in `feeds.ts`. The RPC comes from `RPC_URL_<chainId>`.

## Plugging into the service later

These are out of scope for milestone 1:

- As a historical source in the repair graph: an adapter that reads
  `dex.daily_prices` for (chain, token, day) and returns the price only above a
  confidence threshold. It would be placed after DeFiLlama and Chainlink, and
  before LiveCoinWatch. The row's `block`, `source_pools` and `details`
  make the evidence auditable. Finalized writes to `token_prices` would go
  through the existing repair queue, with a new `source` value in
  `SOURCE_PRIORITY`.
- Serving through the API: the same rows, or a materialized view.
