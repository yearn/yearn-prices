# Milestone 4: the indexer as a historical source

The indexer's daily closes are available to the repair graph as an opt-in
historical source named `dex-indexer`:

- `src/sources/dex-indexer/` reads `dex.daily_prices` from the indexer's own
  database (`INDEXER_DATABASE_URL`).
- It answers only for an exact UTC end-of-day timestamp, and only when the close
  has confidence ≥ 0.5 (`--dex-indexer-min-confidence` changes that).
- Its evidence is the close block and timestamp.
- It is last in `SOURCE_PRIORITY`, so DeFiLlama, Chainlink and every existing
  source are preferred.
- It is never registered in the Worker. Two flags enable it:
  - `replay:historical-adapters --dex-indexer` (read-only);
  - `repair:historical --dex-indexer`, through `runGraphBackfill`'s new
    `extraSources` option.

## Effect on the open repair queue (read-only replay)

`replay:historical-adapters` was run without `--write` against the production
queue snapshot of 2026-12-02 (222,481 open rows). The replay was limited to rows
on days the local indexer has indexed:

- the seven-day test windows of milestone 3;
- mainnet's milestone 1/2 window, 2026-10-25 → 11-30. Mainnet's 17,162 rows in
  that window are sampled to 1,500 to limit load on the shared Tenderly RPC;
- Sonic's full backfill.

Method:

1. Run every row without the indexer.
2. Run the rows the first pass could not price again, with `--dex-indexer`. The
   indexer comes last, so it cannot change a row that is already priced.
3. Count a row as gained only if its priced path contains a `dex-indexer` node.

| Chain | Rows on indexed days | Priced without | Priced with | Gained via the indexer | Still unpriced |
|---|---:|---:|---:|---:|---|
| Ethereum (1), 1,500-row sample | 1,500 | 635 (+468 on rerun) | 1,103 | 0 | 158 invalid, 239 unsupported |
| Optimism (10) | 997 | 799 | 799 | 0 | 196 retryable (adapter call errors), 2 unsupported |
| Base (8453) | 826 | 738 | 738 | 0 | 74 unsupported, 14 invalid |
| Arbitrum (42161) | 599 | 583 | 583 | 0 | 16 unsupported |
| Polygon (137) | 348 | 263 | 263 | 0 | 85 unsupported |
| Sonic (146), full history | 267 | 110 | 110 | 0 | 157 unsupported |
| Katana (747474) | 172 | 171 | 171 | 0 | 1 unsupported |
| Gnosis (100) | 53 | 53 | 53 | 0 | – |
| Berachain (80094) | 46 | 46 | 46 | 0 | – |
| Robinhood (4663) | 13 | 13 | 13 | 0 | – |
| Fantom (250), 2021-01-01 → 2023-07-05 | 351 | 309 | 351 | **42** | – |

The source was queried for every unpriced root (1,457 queries). It
returns correct closes for traded tokens: for example, on Sonic on 2025-01-25,
USDC.e at $0.99999 and wS at $0.539, both at confidence 1.0.

**On recent days, the indexer prices no additional open row on any chain.**
On Fantom's older history, it prices every remaining row before Multichain's
collapse (see below).

- **The rows it can price are already priced.** Mainnet's milestone 2
  validation priced about 1,400 tokens a day. On Base, 160 of the 793 open rows
  in the window have an indexer close, but DeFiLlama or an existing adapter
  prices every one of them.
- **The rows still unpriced are not DEX-traded tokens.** They are vault shares,
  LP tokens and wrappers whose adapter fails. Of the 941 rows still unpriced on Ethereum, Optimism, Base, Arbitrum, Polygon and Sonic, only 3
  have any indexer close on their day, all below 0.5 confidence (0.22–0.29). A
  lower threshold would add at most those 3.
- **Of the 135 mainnet tokens still unpriced,** 33 appear in an indexed pool, 2
  ever get an indexer price and 1 reaches 0.5.
- **Many open rows predate their chain.** 2,448 of Sonic's 2,749 rows are
  before its first block (2024-12-01), and 9,834 of Base's 28,191 are before
  its first block (2023-06-15). No source can price them.

The windows above are recent, where DeFiLlama coverage is best. Most of the
open queue is older: mainnet has 155,802 rows, and 101,652 of them fall in
2024–2025.

### Fantom history

Fantom is the one long history the indexer has (2021 onward, on dRPC):

- **Before 2023-07-06**, 351 open rows fall on indexed days. 309 are priced
  without the indexer, and the indexer prices the other 42 (4 tokens):
  - 39 rows of fBEETS, through WFTM at $1.31 on 2022-03-19 and $0.46 on
    2023-02-27, in line with FTM's market price on those dates;
  - fUSDT at $1.0005, BOO at $1.35, and one Curve LP token through its reserves.
- **After 2023-07-06** the indexer has no Fantom prices, so it cannot gain a
  row. The first replay showed 287 more rows there, but those prices were
  wrong. Fantom has no Chainlink feeds, and its anchors were Multichain-bridged
  USDC, fUSDT, DAI, WETH and WBTC carrying mainnet prices. These kept their
  mainnet value after the bridge was drained, although the tokens had depegged
  by 20–105%. Bridged anchors now take an end date, and Fantom's end on
  2023-07-06 (milestone 3, `b0fba37`). The table above uses the corrected
  data.

## Caveats

- **Mainnet's first pass hit transient RPC failures.** 851 of the 1,500 rows
  came back `retryable`: `eth_call` execution errors, plus one endpoint cooldown
  that affected 20 rows. 468 of them were priced on the second pass with no
  indexer involvement. That is run-to-run noise, not an indexer effect.
- **Further mainnet replays need a dedicated RPC.** Mainnet runs at the
  default concurrency of 2 on the shared RPC. Base ran at concurrency 1.

## No production writes

Every run used `replay:historical-adapters` without `--write`. The queue
snapshot was taken with read-only `SELECT`s in a `READ ONLY` transaction. Only
the local indexer database was written.
