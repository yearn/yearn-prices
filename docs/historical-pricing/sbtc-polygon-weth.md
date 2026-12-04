# Pricing sBTC and Polygon WETH

On 2026-12-04, production had 1,514 open repair targets for these two tokens. With this change a read-only dry run prices 1,512 of them. Nothing has been written.

| Token | Open targets | Priced | Refused |
| --- | ---: | ---: | ---: |
| sBTC, Ethereum `0xfe18…cfc6` | 1,273 | 1,271 | 2 |
| Polygon WETH `0x7ceb…f619` | 241 | 241 | 0 |

**Merging starts the write.** The `warmup` job runs `repair:historical --write` every 15 minutes, so once this is merged it prices these days without the manual command below.

## Why they failed

- **No price by contract.** DeFiLlama has no price for either contract on these days, and there was no other source for them. The exceptions are 29 recent days, which DeFiLlama already prices.
- **Retired price sources.** On 574 days in 2021–2023 the stored WBTC price comes from `binance`, a source the repair no longer accepts. The repair read that row as an input and then rejected the result. It now skips rows from retired sources and fetches a current price. This affects every token that depends on such a row.

## How they are priced

**sBTC** is quoted against WBTC in Curve's renBTC/WBTC/sBTC pool (`0x7fC7…9714`) at the day-close block. It is never priced as BTC: it traded at 92–100% of BTC during most of 2024 and at 2–31% since January 2025. A day is refused when:

- the pool holds less than $20,000 of WBTC, the same floor the other reviewed pools use;
- the quote moved more than 5% in the last hour. This pool has no averaged price, so one trade could otherwise set the day's price.

**Polygon WETH** uses the CoinGecko WETH market through the existing alias list, only after the contract lookup misses. The Polygon bridge held at least as much Ether as the Polygon supply on the five dates checked.

## Results by year

| Token | Year | Open | Priced | Refused | Median ratio to BTC or ETH | Median difference from stored days within 3 days |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| sBTC | 2021 | 241 | 241 | 0 | 1.006 | 0.5% (16 days) |
| sBTC | 2022 | 237 | 237 | 0 | 1.002 | 0.4% (23 days) |
| sBTC | 2023 | 257 | 257 | 0 | 1.000 | 0.5% (43 days) |
| sBTC | 2024 | 62 | 62 | 0 | 0.961 | 0.4% (56 days) |
| sBTC | 2025 | 323 | 321 | 2 | 0.124 | 1.3% (3 days) |
| sBTC | 2026 | 153 | 153 | 0 | 0.030 | 1.2% (16 days) |
| Polygon WETH | 2024 | 226 | 226 | 0 | 1.000 | not comparable (ETH moved) |
| Polygon WETH | 2026 | 15 | 15 | 0 | 1.000 | not comparable (ETH moved) |

- sBTC neighbours are compared as a ratio to BTC, so the market's own move cancels out.
- **Refused:** 2025-04-08 (the quote moved 6.1% in an hour) and 2025-11-11 (29.8%).
- **CoinGecko** has sBTC on 627 of the open days, all in 2021–2023. The median difference is 0.3–0.5%. It lists sBTC at about $1 for ten days in August 2022, so it is a check here and not a source.
- **Polygon WETH** on stored days in 2023–2025 is a median 0.04–0.08% from the CoinGecko WETH price.

## Decision for the owner

**460 of the sBTC days, from 2025-02-12 to 2026-05-19, have no independent price to check against.** They pass both checks above, but the pool held only about $33,000–$216,000 of WBTC. The stored DeFiLlama prices on either side of the gap agree with the pool, though DeFiLlama may read the same pool. If that is too thin, the adapter can be limited to the days outside that gap before merging.

## Effect on other open rows

About **860 other open rows** should become priceable because sBTC now has a price, out of 4,074 open LP and vault rows that depend on sBTC on the same days. This is an estimate from a sample: 161 of those rows were run on this branch, and the ones whose price uses sBTC were run again on `main`. 12 rows were gained.

- Most of the gain is the Yearn vault that holds sBTC, `0x8472…9173` (538 open rows). All 9 of its sampled rows were gained.
- Skipping retired-source rows gains about 520 more of the same rows. Its effect on the rest of the queue was not measured.
- Most other sampled rows already price on `main`; the repair has not reached them yet.
- Polygon WETH gained nothing in 73 sampled rows.

The sampled LP and vault prices for 2025–2026 fit the stored prices of nearby months, with one exception. The stored crvWSBTC price of $23,700 on one day in January 2026 is about ten times what both Curve pools imply, and looks like a stale early-2025 price.

## Writing the prices

[The manifest](sbtc-polygon-weth-manifest.json) lists the 1,512 priced targets. Run from merged `main`:

```sh
TZ=UTC bun run repair:historical --manifest docs/historical-pricing/sbtc-polygon-weth-manifest.json \
  --write --limit 2000 --budget-seconds 3600 --lease-seconds 3900 --concurrency 16 --provider-rps 2 \
  --out sbtc-polygon-weth-write
```

`TZ=UTC` matters: the repair misreads stored timestamps on a machine in another time zone. Leave out `--write` and `--limit` for the dry run. Expect about 21,000 single RPC calls. The dry run sent them as 18,350 requests through a local Multicall proxy.
