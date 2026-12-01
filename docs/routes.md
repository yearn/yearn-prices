# Route Usage

This service exposes a small JSON API for health checks and historical token prices.

## Base Behavior

- All documented routes support `GET`.
- `OPTIONS` requests return `204` with CORS headers.
- All JSON responses include permissive CORS headers.
- `/api/health` is public.
- Price routes require an API key, supplied by either:
  - `Authorization: Bearer <api-key>`
  - `x-api-key: <api-key>`

The worker accepts API keys from environment variables named `API_KEY_*`. The matched suffix is logged as the client id.

## Token Keys

Price routes identify assets with a token key:

```text
<chain>:<token-address>
```

Example:

```text
ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48
```

Supported chain names:

- `ethereum`
- `optimism`
- `gnosis`
- `polygon`
- `sonic`
- `fantom`
- `base`
- `arbitrum`
- `berachain`
- `katana`
- `hyperliquid`

Token addresses must be EVM `0x` addresses with 40 hex characters. Chain names and token addresses are normalized to lowercase.

## Timestamps

Historical price timestamps are Unix timestamps in seconds. The API normalizes every timestamp to the end of its UTC day:

```text
floor(timestamp / 86400) * 86400 + 86399
```

For example, any timestamp on `2024-01-01` UTC is queried as `2024-01-01T23:59:59.000Z`.

## Sources

Price routes accept an optional `source` query parameter. Supported values are:

- `defillama`
- `chainlink`
- `on-chain-oracle`
- `bobs-api`
- `curve`
- `derived`
- `defillama-alias`
- `enso`

`source` filters the stored price rows only. Rows reach the table from the offline jobs:

- `defillama`: `scripts/warmup-prices.ts`, `scripts/backfill-historical-gaps.ts` (alias hits are stored as `defillama`) and `scripts/backfill-defillama-day-alignment.ts` (re-aligns existing rows).
- `curve`, `derived`, `chainlink`: `scripts/warmup-prices.ts`; `derived` also from graph backfill and the targeted historical repair worker. Scheduled work now drains a durable queue rather than running broad warmup.
- `defillama-alias`: no writer. Only rows stored before the request-path registry was removed can match.
- `bobs-api`: optional ypriceAPI source in offline historical graph repair; requires `YPRICEAPI_SIGNER` and `YPRICEAPI_SIGNATURE`.
- `on-chain-oracle`: no writer in this repo.
- `enso`: the spot route never writes `token_prices`. Today's historical read-through may persist a provisional Enso fallback observation when configured; it is not a finalized historical close.

Filtering on a source with no stored rows returns `404` for the single-token route and `200` with an empty `coins` object for `batchHistorical` and `rangeHistorical`.

When `source` is omitted, the API returns the first available row by priority:

1. `defillama`
2. `chainlink`
3. `on-chain-oracle`
4. `bobs-api`
5. `curve`
6. `derived`
7. `defillama-alias`
8. `enso`

## `GET /api/health`

Returns service health. This route does not require authentication.

Example:

```bash
curl http://localhost:8787/api/health
```

Response:

```json
{
  "status": "ok",
  "timestamp": 1719878400
}
```

## `GET /api/prices/historical/:timestamp/:tokenKey`

Returns one exact historical price for one token and one normalized UTC day.

Path parameters:

- `timestamp`: Unix timestamp in seconds.
- `tokenKey`: `<chain>:<token-address>`.

Query parameters:

- `source`: optional price source filter.

A table miss for the current UTC day is answered by one bounded DeFiLlama call (2.5s, no retries) and is not persisted. Closed days, explicit `source` filters, and chains DeFiLlama does not cover stay table-only and return 404.

Example:

```bash
curl \
  -H "Authorization: Bearer $API_KEY" \
  "http://localhost:8787/api/prices/historical/1704153599/ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"
```

Response:

```json
{
  "coins": {
    "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": {
      "price": 1.0001,
      "symbol": "USDC",
      "timestamp": 1704153599,
      "confidence": 0.99,
      "source": "defillama"
    }
  }
}
```

If no stored row exists for the normalized timestamp, the route returns `NOT_FOUND`. It never resolves upstream on the request path. The only scheduled writer is the hourly warmup, which covers Kong `origin=yearn` vault and underlying tokens over the trailing 7 days. A token or day outside that set only gets a row when someone runs a backfill script by hand, so a `404` there does not resolve on its own.

When no stored row exists, the route returns:

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "No historical price found for ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48 at 1704153599"
  }
}
```

## `GET /api/prices/spot`

Resolves the latest spot price for one or more tokens through [Enso](https://docs.enso.build/api-reference/tokens/token-price), batched DeFiLlama current prices, Chainlink feeds, [LiveCoinWatch](https://livecoinwatch.github.io/lcw-api-docs/) when `LIVECOINWATCH_API_KEY` is set, then recursive on-chain derivation, in that order. Underlying tokens use the same market sources. The request and response shapes mirror `batchHistorical`.

The route validates, resolves prices, and returns. It does **not** write to `token_prices`. Spot is a latest-price use case served by the edge cache; persisting a mid-day spot price as that day's historical close would pollute the price history (see the [Cache-Control](#cache-control) section for the edge TTL).

Each returned `timestamp` is the price's own time in Unix seconds — Enso reports a millisecond timestamp, which is converted to seconds (or the current time is used when Enso omits it). LiveCoinWatch reports no observation time, so its quotes carry the lookup time (cached for at most one minute). DeFiLlama observation timestamps are preserved; stale and future-skewed observations are rejected. Derived prices retain their dependency observation times. Unlike the historical routes, spot timestamps are not normalized to a UTC day-end.

Requires the `ENSO_API_KEY` worker secret (`wrangler secret put ENSO_API_KEY`).

Query parameters:

- `coins`: required JSON array of token keys.

The `coins` array lists token keys (`<chain>:<token-address>`):

```json
["ethereum:0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", "base:0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca"]
```

Limits:

- Maximum `50` token keys.
- Duplicate token keys are deduplicated after normalization.

Example:

```bash
curl \
  -H "Authorization: Bearer $API_KEY" \
  --get "http://localhost:8787/api/prices/spot" \
  --data-urlencode 'coins=["ethereum:0x2260fac5e5542a773aa44fbcfedf7c193bc2c599"]'
```

Response:

```json
{
  "coins": {
    "ethereum:0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": {
      "symbol": "WBTC",
      "prices": [
        {
          "timestamp": 1719878399,
          "price": 27052,
          "confidence": 0.99,
          "source": "enso"
        }
      ]
    }
  }
}
```

Each token's single `prices` entry carries the spot price's own Unix-seconds timestamp.

Unlike `batchHistorical`, a token without a price is not omitted — it carries a per-token error envelope with the same shape as a route-level error, so one bad token never fails the whole request:

```json
{
  "coins": {
    "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": {
      "error": { "code": "NOT_FOUND", "message": "No price available for this token" }
    }
  }
}
```

`NOT_FOUND` means no price exists (permanent). `UNAVAILABLE` means an upstream source failed and the request is worth retrying.

## `GET /api/prices/batchHistorical`

Returns exact historical prices for multiple token and timestamp pairs.

Query parameters:

- `coins`: required JSON object encoded into the query string.
- `source`: optional price source filter.

The `coins` object maps token keys to arrays of Unix timestamps:

```json
{
  "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": [1704153599, 1704239999],
  "base:0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca": [1704153599]
}
```

Limits:

- Maximum `50` token keys.
- Maximum `90` timestamps per token.
- Duplicate timestamps for the same token are deduplicated after day-end normalization.

Example:

```bash
curl \
  -H "x-api-key: $API_KEY" \
  --get "http://localhost:8787/api/prices/batchHistorical" \
  --data-urlencode 'coins={"ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48":[1704153599,1704239999]}'
```

Response:

```json
{
  "coins": {
    "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": {
      "symbol": "USDC",
      "prices": [
        {
          "timestamp": 1704153599,
          "price": 1.0001,
          "confidence": 0.99,
          "source": "defillama"
        },
        {
          "timestamp": 1704239999,
          "price": 1.0002,
          "confidence": 0.99,
          "source": "defillama"
        }
      ]
    }
  }
}
```

The route answers from stored rows only. It never resolves upstream on the request path. The hourly warmup covers Kong `origin=yearn` vault and underlying tokens over the trailing 7 days; any other token or older day only gets a row from a manually run backfill, so an omitted pair there stays omitted.

Only found prices are returned. Pairs missing from the table are omitted from the response, and the batch is marked partial.

## `GET /api/prices/rangeHistorical`

Returns historical prices for one or more token ranges.

Query parameters:

- `coins`: required JSON object encoded into the query string.
- `source`: optional price source filter.

The `coins` object maps token keys to `[start, end]` Unix timestamp ranges:

```json
{
  "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": [1704067200, 1704239999]
}
```

Both `start` and `end` are normalized to UTC day-end timestamps. The route returns rows whose stored timestamp is between the normalized start and end, inclusive.

Limits:

- Maximum `50` token keys.
- Maximum `366` normalized UTC days per token range.
- Range start must be less than or equal to range end after normalization.

Example:

```bash
curl \
  -H "Authorization: Bearer $API_KEY" \
  --get "http://localhost:8787/api/prices/rangeHistorical" \
  --data-urlencode 'coins={"ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48":[1704067200,1704239999]}'
```

Response:

```json
{
  "coins": {
    "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": {
      "symbol": "USDC",
      "prices": [
        {
          "timestamp": 1704153599,
          "price": 1.0001,
          "confidence": 0.99,
          "source": "defillama"
        },
        {
          "timestamp": 1704239999,
          "price": 1.0002,
          "confidence": 0.99,
          "source": "defillama"
        }
      ]
    }
  }
}
```

Only found prices are returned. Missing days are omitted from the response.

## Errors

Errors use this JSON shape:

```json
{
  "error": {
    "code": "INVALID_INPUT",
    "message": "Invalid coins query parameter"
  }
}
```

Known error codes:

- `INVALID_INPUT`: `400`
- `UNAUTHORIZED`: `401`
- `NOT_FOUND`: `404`
- `RATE_LIMITED`: `429`
- `INTERNAL_ERROR`: `500`

Common error cases:

- Missing API key: `UNAUTHORIZED`.
- Invalid API key: `UNAUTHORIZED`.
- Missing `coins` query parameter: `INVALID_INPUT`.
- Invalid `coins` JSON: `INVALID_INPUT`.
- Unsupported `source`: `INVALID_INPUT`.
- Unknown route: `NOT_FOUND`.

## Cache-Control

Price responses set cache headers based on the requested timestamps and whether every requested value was found.

- Historical non-today exact price: `public, s-maxage=2592000, max-age=3600`
- Requests involving today's UTC day, or a batch pair whose day has not closed yet: `public, s-maxage=300, max-age=3600, stale-while-revalidate=14400`
- Fully resolved batch or range for past days: `public, s-maxage=2592000, max-age=3600`
- Partially resolved batch or range for past days: `public, s-maxage=300, max-age=300`
- Historical not found responses: `public, s-maxage=300, max-age=300`
- Spot: `public, s-maxage=120, stale-while-revalidate=600`

Unfiltered historical requests can fill missing prices through DeFiLlama read-through. Requests do not read or write the durable repair queue; arbitrary misses do not create background retry work. Daily reconciliation discovers recent Yearn targets, closed provisional observations and the gap inventory. Source-filtered requests retain stored-row-only semantics. Repair retries use persistent backoff; cache expiry alone does not guarantee a price will become available. See the [targeted repair runbook](historical-pricing/targeted-repair.md).

## Edge caching

Worker-generated responses do not populate Cloudflare's edge cache from a `Cache-Control` header alone — that header only drives the client/browser cache. Successful `GET` responses for all price routes are therefore stored in the edge cache (`caches.default`) explicitly and served from it on subsequent requests, using the TTLs above. A request is served from the edge before any Enso fetch or database query runs. Historical cache keys include a worker-controlled incident revision; deploying a new revision bypasses older entries for exact, batch and range requests, including source filters.

Spot has no upstream cache policy (Enso sends only a weak `etag`), so its `s-maxage=120` is a chosen shared-cache TTL — short enough to keep prices fresh, long enough to absorb bursts — mirroring the Enso proxy already shipping in yearn.fi.

The store/TTL decision is delegated to the Cache API: `caches.default.put()` reads the response's `Cache-Control`, refusing `no-store`/`private` and deriving the edge TTL from `s-maxage` (falling back to `max-age`, then `Expires`). Only successful responses are offered to `put()` — errors return straight from the worker's catch block and are never edge-stored (generic errors additionally carry `no-store` for downstream caches; historical not-found is the deliberate exception, returning a short-lived cacheable negative result). Today's data sets `s-maxage=300` so the shared edge refreshes every ~5min, tracking the hourly warmup far more closely than the 1h browser `max-age`. The cache key is the request URL canonicalized first (sorted query params, and `coins` re-serialized with sorted keys and lowercased addresses) so requests that differ only in JSON ordering, whitespace, or address casing share one entry. Positional arrays — a range's `[start, end]` and a batch token's timestamp list — are never reordered, so two requests that differ in those never collide.

Known invalid provider observations are quarantined before source selection.
See the [Curve LP repair runbook](historical-pricing/curve-lp-repair.md) for the
incident targets and the public `revision=2026-11-curve-write-down-v3` query parameter
consumers must use to bypass previously delivered immutable responses. The new
cache policy cannot retroactively evict a browser response that is never re-requested.

Write-down overrides serve depleted alETH/ETH and msETH/ETH LPs at zero from their incident cutoffs, without storing zero rows. Explicit source filters bypass overrides on historical routes only; spot always applies them. Spot and historical edge keys use `2026-11-curve-write-down-v3`. Spot Enso quotes for known Curve LPs (an accepted `curve` row exists) reject zero supply and retain the 4x virtual-price bound; RPC and DB failures remain fail-open.

Spot ignores `source`. The production spot registry registers Enso and on-chain sources, not a DeFiLlama spot source. Spot runs one batched known-LP query per request and guards only those tokens, as read-through does; a Curve LP never priced on-chain stays unguarded. Child-token quotes inside on-chain adapters are not guarded, but a written-down child is withheld, so its parent derivation fails instead of using the market quote. The known-LP lookup has a 1 s budget; on timeout, error, or no `DATABASE_URL`, spot prices every token unguarded.

Spot guards at most 8 known Curve LPs per request, in request order (the same count bound as historical read-through). Remaining tokens are priced unguarded.
