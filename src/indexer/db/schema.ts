import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  real,
  serial,
  smallint,
  text,
  timestamp,
  uniqueIndex
} from 'drizzle-orm/pg-core'

/**
 * The DEX indexer owns the `dex` schema. Nothing in the Worker reads it and
 * nothing here writes `public.token_prices`; see docs/indexer/README.md.
 *
 * Storage layout (milestone 2): tokens and pools get integer ids, and every
 * high-volume table keys on those ids, epoch hours/days and `real` values.
 * Full pool state is written only when it changes; `pool_days` keeps the small
 * per-day depth and state hash the next day needs.
 */
export const dex = pgSchema('dex')

export const dexTokens = dex.table(
  'tokens',
  {
    id: serial().primaryKey(),
    chainId: integer('chain_id').notNull(),
    address: text().notNull(),
    symbol: text(),
    /** Null until `decimals()` succeeded; such tokens are never priced. */
    decimals: smallint(),
    /** Whether metadata has been read successfully. Ids are created before metadata is known. */
    metaRead: boolean('meta_read').notNull().default(false)
  },
  (table) => [
    uniqueIndex('dex_tokens_chain_address_idx').on(table.chainId, table.address),
    check('dex_tokens_address_check', sql`${table.address} ~ '^0x[0-9a-f]{40}$'`)
  ]
)

export const dexPools = dex.table(
  'pools',
  {
    id: serial().primaryKey(),
    chainId: integer('chain_id').notNull(),
    /** Lowercase pool address, or the 32-byte pool id for Balancer v2 and Uniswap v4. */
    poolKey: text('pool_key').notNull(),
    /** Contract address when it differs from the key (Balancer pool token); null otherwise. */
    address: text(),
    /** Discovery source id from the chain config (e.g. `uniswap-v3`, `aerodrome-v2`). */
    source: text().notNull(),
    kind: text().notNull(),
    /** Token ids in pool order. Native ETH is stored as the wrapped native token. */
    tokens: integer().array().notNull(),
    /** Fee in parts per million when the factory event carries it, else null. */
    feePpm: integer('fee_ppm'),
    createdBlock: bigint('created_block', { mode: 'number' }),
    /** Decoder-specific data (Curve index ABI and underlying coins, v4 hooks, …); null for most pools. */
    meta: jsonb(),
    /**
     * Epoch day the pool first held the liquidity floor. Bars and states are
     * stored only for tracked pools, which keeps junk pools out of storage.
     */
    trackedFromDay: integer('tracked_from_day')
  },
  (table) => [
    uniqueIndex('dex_pools_chain_key_idx').on(table.chainId, table.poolKey),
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
 * Hourly trade bars after outlier filtering. Pairs are stored once with the
 * lower token address as `token`; the inverse price is volume_token/volume_quote.
 * `hour` is hours since the Unix epoch.
 */
export const dexHourlyBars = dex.table(
  'hourly_bars',
  {
    pool: integer().notNull(),
    token: integer().notNull(),
    quote: integer().notNull(),
    hour: integer().notNull(),
    volumeToken: real('volume_token').notNull(),
    volumeQuote: real('volume_quote').notNull(),
    tradeCount: integer('trade_count').notNull(),
    droppedCount: integer('dropped_count').notNull(),
    lastPrice: real('last_price')
  },
  (table) => [
    primaryKey({ columns: [table.pool, table.token, table.quote, table.hour], name: 'dex_hourly_bars_pkey' }),
    index('dex_hourly_bars_hour_idx').on(table.hour)
  ]
)

/** Every pool read at a close: depth and state hash. `day` is days since the Unix epoch. */
export const dexPoolDays = dex.table(
  'pool_days',
  {
    pool: integer().notNull(),
    day: integer().notNull(),
    liquidityUsd: real('liquidity_usd'),
    stateHash: bigint('state_hash', { mode: 'bigint' }).notNull()
  },
  (table) => [
    primaryKey({ columns: [table.pool, table.day], name: 'dex_pool_days_pkey' }),
    index('dex_pool_days_day_idx').on(table.day)
  ]
)

/**
 * Full pool state at a close, written only when the state hash differs from
 * the pool's previous stored state. The state on day D is the latest row at or
 * before D.
 */
export const dexPoolStates = dex.table(
  'pool_states',
  {
    pool: integer().notNull(),
    day: integer().notNull(),
    block: bigint({ mode: 'number' }).notNull(),
    /** Decimal-adjusted balances in pool token order. */
    balances: real().array().notNull(),
    /** Close spot quotes as [token id, quote id, price] triples, flattened. */
    spot: doublePrecision().array().notNull()
  },
  (table) => [primaryKey({ columns: [table.pool, table.day], name: 'dex_pool_states_pkey' })]
)

/** Daily close prices, one row per (token, day). `day` is days since the Unix epoch. */
export const dexDailyPrices = dex.table(
  'daily_prices',
  {
    token: integer().notNull(),
    day: integer().notNull(),
    price: doublePrecision().notNull(),
    confidence: real().notNull(),
    liquidityUsd: real('liquidity_usd'),
    volumeUsd: real('volume_usd'),
    /** 0 chainlink, 1 dex-spot, 2 dex-vwap, 3 bridged anchor. */
    method: smallint().notNull(),
    hops: smallint().notNull(),
    candidates: smallint().notNull(),
    keptCandidates: smallint('kept_candidates').notNull(),
    /** Up to 8 pool ids that produced the price. */
    sourcePools: integer('source_pools').array().notNull(),
    /** For anchors: the price the DEX graph alone implies. */
    dexPrice: doublePrecision('dex_price'),
    /** Confidence factors in a fixed order; see CONFIDENCE_FACTORS in pricing/quality.ts. */
    factors: real().array()
  },
  (table) => [
    primaryKey({ columns: [table.token, table.day], name: 'dex_daily_prices_pkey' }),
    index('dex_daily_prices_day_idx').on(table.day),
    check('dex_daily_prices_price_check', sql`${table.price} > 0`),
    check('dex_daily_prices_confidence_check', sql`${table.confidence} >= 0 AND ${table.confidence} <= 1`)
  ]
)
