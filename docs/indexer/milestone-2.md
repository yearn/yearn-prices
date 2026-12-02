# Milestone 2: Uniswap v4 and compact storage (Ethereum mainnet)

Measured on the same November 2026 mainnet window as milestone 1, with
2026-10-25 → 2026-10-31 as warmup. Design details are in [README.md](README.md).

## Storage

| Per month (mainnet, November 2026) | Milestone 1 | Milestone 2 |
|---|---:|---:|
| Hourly bars | 0.47 GB (26.8k rows/day × 584 B) | 0.07 GB (19.7k rows/day × 121 B) |
| Pool states | 0.32 GB (20.8k rows/day × 520 B) | 0.011 GB (2.3k changed rows/day × 157 B) |
| Pool days | n/a | 0.010 GB (3.8k rows/day × 89 B) |
| Daily prices | 0.03 GB (1.5k rows/day × 711 B) | 0.010 GB (1.7k rows/day × 207 B) |
| **Total** | **0.84 GB** | **0.10 GB** (8× smaller) |
| One-time `pools` + `tokens` | 0.30 GB + 0.01 GB | 0.36 GB + 0.13 GB (830k pools incl. 217k v4; 638k tokens) |

Bytes per row include the indexes (`pg_total_relation_size / reltuples`).

- Integer keys and `real` values cut a bar from 584 to 121 bytes.
- Change-only state writes cut pool states by 9×.
- Tracking cut the stored pool set from about 20.8k pools per day to the 3.8k
  that held the floor. Bars dropped from 26.8k to 19.7k per day even though v4
  adds about 60% more swap logs.

The storage figures come from the full 37-day run, made before the v4 depth fix
described below. That run tracked a few more v4 pools than it should have, so
the figures are an upper bound.

The `pools` and `tokens` tables grew: they now hold every token of every pool
(token ids instead of addresses), including the 217k v4 pools. They do not grow
with time, only with new pools.

## Uniswap v4

- Discovery: 217,072 pools from `Initialize` events, from block 21,688,329, in
  85 seconds.
- v4 is 39% of mainnet swap events: 332k logs per day with v4 versus 206k
  without in November.
- The swap sign convention (negative is paid into the pool) was checked on
  5,292 consecutive swap pairs against the sqrtPrice movement, with no exceptions.

### Depth

A v4 pool holds no tokens of its own: the PoolManager holds every pool's. Depth
is therefore computed from liquidity. The first version assumed the active
liquidity spanned ±10% of the price, which overstated tightly concentrated pools
by orders of magnitude. A tick-spacing-1 wUSDM pool read as $2.6B deep. The
shipped version reads the tick bitmap and each initialized tick's
`liquidityNet` within ±1% (two extra Multicall phases) and walks the liquidity
across them.

That change matters for the result. With inflated depth, v4 appeared to add 43%
more tokens at confidence ≥ 0.5 (181 vs 127 per day). With correct depth the
gain mostly disappears:

| 2026-11-26 → 30 | Milestone 1 (no v4) | Milestone 2 |
|---|---:|---:|
| Tokens priced per day | 1,455 | 1,404 |
| Tokens at confidence ≥ 0.5 per day | 127 | 123 |
| Prices that use a v4 pool / only v4 pools | – | 56 / 31 per day |
| Confident prices that use a v4 pool / only v4 pools | – | 26 / 2 per day |

v4 mostly adds candidates to tokens that were already priced. It prices about
30 more tokens per day, and most of those are below 0.5 confidence. The
milestone 1 days are not directly comparable:
- tracking now keeps sub-floor pools out of the trade history the median filter uses;
- milestone 1's numbers covered the whole month.

### Hooks

The hook address is kept for every pool. Pools whose hook has a swap
return-delta permission (custom curves) are excluded as price evidence.

## Accuracy (2026-11-26 → 30, deepest 150 non-anchor tokens vs DeFiLlama)

| Confidence | Token-days | Median error | p90 | Within 1% | Within 5% |
|---|---:|---:|---:|---:|---:|
| ≥ 0.8 | 89 | 0.04% | 0.34% | 100% | 100% |
| 0.5 – 0.8 | 321 | 0.15% | 0.61% | 96% | 100% |
| 0.3 – 0.5 | 214 | 0.20% | 0.87% | 92% | 99% |
| < 0.3 | 89 | 0.14% | 2.26% | 88% | 92% |

The report now lists token-days where the DEX price and DeFiLlama differ by
more than 10× separately. In this window that is only wUSDM
(`0x57f5…7812`): about $1.08 on the DEX against $0.00000001 on DeFiLlama, so
DeFiLlama is the one that is wrong.

## Cost

| Per day (mainnet, November) | Milestone 1 | Milestone 2 |
|---|---:|---:|
| RPC requests | 236 | 198 (180–235 after the v4 depth phases) |
| Swap logs fetched | 206k | 342k |
| Pools read at the close | 20.8k | 11.5k |
| Wall clock | 64 s | 67 s |
| Discovery (one-time) | 333 requests, 5.2 min | 365 requests, 7.4 min |

## Not changed

Pricing, confidence and anchors are unchanged from milestone 1, except that
pool depth for the floor and weights now comes from the v4 tick walk on v4
pools. The trade filters are also unchanged.
