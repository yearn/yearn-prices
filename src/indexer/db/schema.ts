import { sql } from 'drizzle-orm'
import {
  bigint,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp
} from 'drizzle-orm/pg-core'

/**
 * The DEX indexer owns the `dex` schema. Nothing in the Worker reads it and
 * nothing here writes `public.token_prices`; see docs/indexer/README.md.
 */
export const dex = pgSchema('dex')

export const dexTokens = dex.table(
  'tokens',
  {
    chainId: integer('chain_id').notNull(),
    address: text().notNull(),
    symbol: text(),
    /** Null when `decimals()` failed; such tokens are never priced. */
    decimals: smallint(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull()
  },
  (table) => [
    primaryKey({ columns: [table.chainId, table.address], name: 'dex_tokens_pkey' }),
    check('dex_tokens_address_check', sql`${table.address} ~ '^0x[0-9a-f]{40}$'`)
  ]
)

export const dexPools = dex.table(
  'pools',
  {
    chainId: integer('chain_id').notNull(),
    /** Pool address, or the 32-byte pool id for Balancer v2. */
    poolId: text('pool_id').notNull(),
    address: text().notNull(),
    /** Discovery source id from the chain config (e.g. `uniswap-v3`, `curve-factory-v2`). */
    source: text().notNull(),
    kind: text().notNull(),
    /** Lowercase token addresses in pool order. Native ETH is stored as the wrapped native token. */
    tokens: text().array().notNull(),
    /** Fee in parts per million when the factory event carries it (v2 is 3000), else null. */
    feePpm: integer('fee_ppm'),
    createdBlock: bigint('created_block', { mode: 'number' }),
    /** Decoder-specific data: Curve index ABI, underlying coins, native index; Balancer specialization. */
    meta: jsonb().notNull().default(sql`'{}'::jsonb`)
  },
  (table) => [
    primaryKey({ columns: [table.chainId, table.poolId], name: 'dex_pools_pkey' }),
    index('dex_pools_tokens_idx').using('gin', table.tokens)
  ]
)

/** Resumable progress per chain and stage. `cursor` is a block for discovery and a day for daily stages. */
export const dexCheckpoints = dex.table(
  'checkpoints',
  {
    chainId: integer('chain_id').notNull(),
    stage: text().notNull(),
    cursor: bigint({ mode: 'number' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow().notNull()
  },
  (table) => [primaryKey({ columns: [table.chainId, table.stage], name: 'dex_checkpoints_pkey' })]
)

/** One row per processed UTC day: close block and run statistics (RPC calls, logs, timing). */
export const dexDays = dex.table(
  'days',
  {
    chainId: integer('chain_id').notNull(),
    day: date({ mode: 'string' }).notNull(),
    closeBlock: bigint('close_block', { mode: 'number' }).notNull(),
    closeTimestamp: bigint('close_timestamp', { mode: 'number' }).notNull(),
    firstBlock: bigint('first_block', { mode: 'number' }).notNull(),
    stats: jsonb().notNull().default(sql`'{}'::jsonb`),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'string' })
  },
  (table) => [primaryKey({ columns: [table.chainId, table.day], name: 'dex_days_pkey' })]
)

/**
 * Hourly trade bars after outlier filtering. Pairs are stored once with
 * `token < quote` by address; the inverse price is volume_token/volume_quote.
 */
export const dexHourlyBars = dex.table(
  'hourly_bars',
  {
    chainId: integer('chain_id').notNull(),
    poolId: text('pool_id').notNull(),
    hour: timestamp({ withTimezone: true, mode: 'string' }).notNull(),
    token: text().notNull(),
    quote: text().notNull(),
    volumeToken: doublePrecision('volume_token').notNull(),
    volumeQuote: doublePrecision('volume_quote').notNull(),
    tradeCount: integer('trade_count').notNull(),
    droppedCount: integer('dropped_count').notNull(),
    lastPrice: doublePrecision('last_price'),
    lastTradeBlock: bigint('last_trade_block', { mode: 'number' })
  },
  (table) => [
    primaryKey({
      columns: [table.chainId, table.poolId, table.token, table.quote, table.hour],
      name: 'dex_hourly_bars_pkey'
    }),
    index('dex_hourly_bars_hour_idx').on(table.chainId, table.hour)
  ]
)

/** Pool state read with Multicall at each day-close block. */
export const dexPoolStates = dex.table(
  'pool_states',
  {
    chainId: integer('chain_id').notNull(),
    poolId: text('pool_id').notNull(),
    day: date({ mode: 'string' }).notNull(),
    block: bigint({ mode: 'number' }).notNull(),
    /** Decimal-adjusted balances in pool token order. */
    balances: doublePrecision().array().notNull(),
    /** Close spot quotes: [{ token, quote, price }] with price = quote units per token. */
    spot: jsonb().notNull(),
    liquidityUsd: doublePrecision('liquidity_usd'),
    /** Hash of the raw state; equal hashes on consecutive days mean the pool did not change. */
    stateHash: text('state_hash').notNull()
  },
  (table) => [
    primaryKey({ columns: [table.chainId, table.poolId, table.day], name: 'dex_pool_states_pkey' }),
    index('dex_pool_states_day_idx').on(table.chainId, table.day)
  ]
)

/** Daily close prices, one row per (chain, token, day). */
export const dexDailyPrices = dex.table(
  'daily_prices',
  {
    chainId: integer('chain_id').notNull(),
    token: text().notNull(),
    day: date({ mode: 'string' }).notNull(),
    /** End-of-day timestamp (23:59:59 UTC). */
    timestamp: bigint({ mode: 'number' }).notNull(),
    block: bigint({ mode: 'number' }).notNull(),
    price: doublePrecision().notNull(),
    confidence: doublePrecision().notNull(),
    liquidityUsd: doublePrecision('liquidity_usd'),
    volumeUsd: doublePrecision('volume_usd'),
    /** `chainlink`, `dex-spot` (close state) or `dex-vwap` (trades only). */
    method: text().notNull(),
    hops: smallint().notNull(),
    sourcePools: text('source_pools').array().notNull(),
    /** For anchors: the price the DEX graph alone implies, for validation. */
    dexPrice: doublePrecision('dex_price'),
    details: jsonb().notNull().default(sql`'{}'::jsonb`)
  },
  (table) => [
    primaryKey({ columns: [table.chainId, table.token, table.day], name: 'dex_daily_prices_pkey' }),
    index('dex_daily_prices_day_idx').on(table.chainId, table.day),
    check('dex_daily_prices_price_check', sql`${table.price} > 0`),
    check('dex_daily_prices_confidence_check', sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`)
  ]
)
