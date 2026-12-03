import { and, eq, gte, lt, type SQL, sql } from 'drizzle-orm'
import { type DatabaseConnection, database, executeSql } from '../../db/orm'
import { chunk } from '../../utils/collections'
import type { DexKind } from '../config'
import type { PoolRecord, TokenInfo } from '../dex/types'
import { dexCheckpoints, dexDailyPrices, dexDays, dexHourlyBars, dexPoolDays, dexPoolStates } from './schema'

const INSERT_CHUNK = 1_000
const LOOKUP_CHUNK = 5_000
const DAY = 86_400

export type DayRow = typeof dexDays.$inferInsert

/** A bar keyed by pool key and token addresses; the store maps them to ids. */
export interface BarRow {
  poolId: string
  token: string
  quote: string
  /** Hour start, unix seconds. */
  hour: number
  volumeToken: number
  volumeQuote: number
  tradeCount: number
  droppedCount: number
  lastPrice: number | null
}

export interface PoolDayRow {
  poolId: string
  liquidityUsd: number | null
  stateHash: bigint
  /** Full state is written to pool_states only when `changed`. */
  changed: boolean
  block: number
  balances: number[]
  spot: Array<{ token: string; quote: string; price: number }>
}

export type PriceMethod = 'chainlink' | 'dex-spot' | 'dex-vwap' | 'bridged'
export const PRICE_METHODS: PriceMethod[] = ['chainlink', 'dex-spot', 'dex-vwap', 'bridged']

export interface DailyPriceRow {
  token: string
  price: number
  confidence: number
  liquidityUsd: number | null
  volumeUsd: number | null
  method: PriceMethod
  hops: number
  candidates: number
  keptCandidates: number
  sourcePools: string[]
  dexPrice: number | null
  factors: number[] | null
}

/** Days since the Unix epoch for a YYYY-MM-DD string. */
export function epochDay(day: string): number {
  return Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000 / DAY)
}

export function dayFromEpoch(epoch: number): string {
  return new Date(epoch * DAY * 1000).toISOString().slice(0, 10)
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + DAY * 1000).toISOString().slice(0, 10)
}

const chainKey = (chainId: number, value: string) => `${chainId}:${value}`

interface PoolRow {
  id: number
  chain_id: number
  pool_key: string
  address: string | null
  source: string
  kind: string
  token_addresses: string[]
  fee_ppm: number | null
  created_block: string | number | null
  meta: Record<string, unknown> | null
  tracked_from_day: number | null
}

const POOL_SELECT = sql`SELECT p.id, p.chain_id, p.pool_key, p.address, p.source, p.kind, p.fee_ppm, p.created_block, p.meta, p.tracked_from_day,
  ARRAY(SELECT t.address FROM unnest(p.tokens) WITH ORDINALITY AS u(id, o) JOIN dex.tokens t ON t.id = u.id ORDER BY u.o) AS token_addresses
  FROM dex.pools p`

function toPoolRecord(row: PoolRow): PoolRecord {
  return {
    id: row.id,
    chainId: row.chain_id,
    poolId: row.pool_key,
    address: row.address ?? row.pool_key,
    source: row.source,
    kind: row.kind as DexKind,
    tokens: row.token_addresses,
    feePpm: row.fee_ppm,
    createdBlock: row.created_block === null ? null : Number(row.created_block),
    meta: row.meta ?? {},
    trackedFromDay: row.tracked_from_day
  }
}

/**
 * All indexer persistence. Callers work with addresses and pool keys; the
 * store maps them to integer ids. Every write is an upsert or a
 * delete-then-insert of one day, so re-runs are idempotent.
 */
export class IndexerStore {
  private readonly tokenIdCache = new Map<string, number>()
  private readonly tokenAddressCache = new Map<number, string>()
  private readonly poolIdCache = new Map<string, number>()
  private readonly poolKeyCache = new Map<number, string>()

  constructor(private readonly connection: DatabaseConnection) {}

  private get db() {
    return database(this.connection)
  }

  async getCheckpoint(chainId: number, stage: string): Promise<number | null> {
    const rows = await this.db
      .select({ cursor: dexCheckpoints.cursor })
      .from(dexCheckpoints)
      .where(and(eq(dexCheckpoints.chainId, chainId), eq(dexCheckpoints.stage, stage)))
    return rows[0]?.cursor ?? null
  }

  async setCheckpoint(chainId: number, stage: string, cursor: number): Promise<void> {
    await this.db
      .insert(dexCheckpoints)
      .values({ chainId, stage, cursor })
      .onConflictDoUpdate({
        target: [dexCheckpoints.chainId, dexCheckpoints.stage],
        set: { cursor, updatedAt: sql`now()` }
      })
  }

  /** Ids for token addresses, creating rows (without metadata) for unknown tokens. */
  async tokenIds(chainId: number, addresses: Iterable<string>): Promise<Map<string, number>> {
    const wanted = [...new Set(addresses)]
    const missing = wanted.filter((address) => !this.tokenIdCache.has(chainKey(chainId, address)))
    for (const batch of chunk(missing, LOOKUP_CHUNK)) {
      await executeSql(
        this.connection,
        sql`INSERT INTO dex.tokens (chain_id, address) SELECT ${chainId}, a FROM unnest(${sql.param(batch)}::text[]) AS a
            ON CONFLICT (chain_id, address) DO NOTHING`
      )
      const rows = await executeSql<{ id: number; address: string }>(
        this.connection,
        sql`SELECT id, address FROM dex.tokens WHERE chain_id = ${chainId} AND address = ANY(${sql.param(batch)}::text[])`
      )
      for (const row of rows.rows) {
        this.tokenIdCache.set(chainKey(chainId, row.address), row.id)
        this.tokenAddressCache.set(row.id, row.address)
      }
    }
    return new Map(wanted.map((address) => [address, this.tokenIdCache.get(chainKey(chainId, address)) as number]))
  }

  private async tokenAddresses(ids: Iterable<number>): Promise<Map<number, string>> {
    const missing = [...new Set(ids)].filter((id) => !this.tokenAddressCache.has(id))
    for (const batch of chunk(missing, LOOKUP_CHUNK)) {
      const rows = await executeSql<{ id: number; address: string; chain_id: number }>(
        this.connection,
        sql`SELECT id, address, chain_id FROM dex.tokens WHERE id = ANY(${sql.param(batch)}::int[])`
      )
      for (const row of rows.rows) {
        this.tokenAddressCache.set(row.id, row.address)
        this.tokenIdCache.set(chainKey(row.chain_id, row.address), row.id)
      }
    }
    return this.tokenAddressCache
  }

  /** Ids for known pool keys (pools are created by discovery); unknown keys are absent. */
  async poolIds(chainId: number, keys: Iterable<string>): Promise<Map<string, number>> {
    const wanted = [...new Set(keys)]
    const missing = wanted.filter((key) => !this.poolIdCache.has(chainKey(chainId, key)))
    for (const batch of chunk(missing, LOOKUP_CHUNK)) {
      const rows = await executeSql<{ id: number; pool_key: string }>(
        this.connection,
        sql`SELECT id, pool_key FROM dex.pools WHERE chain_id = ${chainId} AND pool_key = ANY(${sql.param(batch)}::text[])`
      )
      for (const row of rows.rows) {
        this.poolIdCache.set(chainKey(chainId, row.pool_key), row.id)
        this.poolKeyCache.set(row.id, row.pool_key)
      }
    }
    const result = new Map<string, number>()
    for (const key of wanted) {
      const id = this.poolIdCache.get(chainKey(chainId, key))
      if (id !== undefined) result.set(key, id)
    }
    return result
  }

  /**
   * Upserts pools. Token lists merge (Balancer registers tokens in a separate
   * event), and meta merges key-wise so a later link step can add fields.
   */
  async upsertPools(pools: PoolRecord[]): Promise<void> {
    const deduped = new Map<string, PoolRecord>()
    for (const pool of pools) {
      const key = chainKey(pool.chainId, pool.poolId)
      const existing = deduped.get(key)
      deduped.set(
        key,
        existing
          ? {
              ...existing,
              tokens: [...new Set([...existing.tokens, ...pool.tokens])],
              meta: { ...existing.meta, ...pool.meta },
              createdBlock: existing.createdBlock ?? pool.createdBlock
            }
          : pool
      )
    }
    const byChain = new Map<number, PoolRecord[]>()
    for (const pool of deduped.values()) {
      const list = byChain.get(pool.chainId) ?? []
      list.push(pool)
      byChain.set(pool.chainId, list)
    }
    for (const [chainId, list] of byChain) {
      const ids = await this.tokenIds(
        chainId,
        list.flatMap((pool) => pool.tokens)
      )
      for (const rows of chunk(list, INSERT_CHUNK)) {
        const values = rows.map(
          (pool) =>
            sql`(${chainId}, ${pool.poolId}, ${pool.address === pool.poolId ? null : pool.address}, ${pool.source}, ${pool.kind},
                 ${sql.param(pool.tokens.map((token) => ids.get(token) as number))}::int[], ${pool.feePpm}::int, ${pool.createdBlock}::bigint,
                 ${Object.keys(pool.meta).length ? JSON.stringify(pool.meta) : null}::jsonb)`
        )
        await executeSql(
          this.connection,
          sql`INSERT INTO dex.pools (chain_id, pool_key, address, source, kind, tokens, fee_ppm, created_block, meta)
              VALUES ${sql.join(values, sql`, `)}
              ON CONFLICT (chain_id, pool_key) DO UPDATE SET
                tokens = ARRAY(SELECT t FROM (SELECT t, min(o) AS o FROM unnest(dex.pools.tokens || excluded.tokens) WITH ORDINALITY AS u(t, o) GROUP BY t) AS s ORDER BY o),
                meta = CASE WHEN excluded.meta IS NULL THEN dex.pools.meta ELSE COALESCE(dex.pools.meta, '{}'::jsonb) || excluded.meta END,
                fee_ppm = COALESCE(excluded.fee_ppm, dex.pools.fee_ppm),
                created_block = LEAST(dex.pools.created_block, excluded.created_block)`
        )
      }
    }
  }

  private async selectPools(where: SQL): Promise<PoolRecord[]> {
    const result = await executeSql<PoolRow>(this.connection, sql`${POOL_SELECT} WHERE ${where}`)
    const pools = result.rows.map(toPoolRecord)
    for (const pool of pools) {
      this.poolIdCache.set(chainKey(pool.chainId, pool.poolId), pool.id as number)
      this.poolKeyCache.set(pool.id as number, pool.poolId)
    }
    return pools
  }

  async poolsByKind(chainId: number, kind: DexKind): Promise<PoolRecord[]> {
    return this.selectPools(sql`p.chain_id = ${chainId} AND p.kind = ${kind}`)
  }

  async poolsById(chainId: number, poolKeys: string[]): Promise<PoolRecord[]> {
    const result: PoolRecord[] = []
    for (const keys of chunk([...new Set(poolKeys)], LOOKUP_CHUNK)) {
      result.push(
        ...(await this.selectPools(sql`p.chain_id = ${chainId} AND p.pool_key = ANY(${sql.param(keys)}::text[])`))
      )
    }
    return result
  }

  async poolsWithTokens(chainId: number, tokens: string[]): Promise<PoolRecord[]> {
    if (tokens.length === 0) return []
    const ids = [...(await this.tokenIds(chainId, tokens)).values()]
    return this.selectPools(sql`p.chain_id = ${chainId} AND p.tokens && ${sql.param(ids)}::int[]`)
  }

  /** Which of `tokens` appear in any discovered pool. */
  async tokensInPools(chainId: number, tokens: string[]): Promise<Set<string>> {
    const found = new Set<string>()
    for (const batch of chunk([...new Set(tokens)], 2_000)) {
      const result = await executeSql<{ address: string }>(
        this.connection,
        sql`SELECT t.address FROM dex.tokens t
            WHERE t.chain_id = ${chainId} AND t.address = ANY(${sql.param(batch)}::text[])
              AND EXISTS (SELECT 1 FROM dex.pools p WHERE p.tokens @> ARRAY[t.id])`
      )
      for (const row of result.rows) found.add(row.address)
    }
    return found
  }

  async poolCounts(chainId: number): Promise<Record<string, number>> {
    const rows = await executeSql<{ source: string; n: number }>(
      this.connection,
      sql`SELECT source, count(*)::int AS n FROM dex.pools WHERE chain_id = ${chainId} GROUP BY source ORDER BY source`
    )
    return Object.fromEntries(rows.rows.map((row) => [row.source, Number(row.n)]))
  }

  /** Records that pools held the liquidity floor on `day` (keeps the earliest such day). */
  async markTracked(chainId: number, poolKeys: string[], day: string): Promise<void> {
    const epoch = epochDay(day)
    const ids = [...(await this.poolIds(chainId, poolKeys)).values()]
    for (const batch of chunk(ids, LOOKUP_CHUNK)) {
      await executeSql(
        this.connection,
        sql`UPDATE dex.pools SET tracked_from_day = LEAST(COALESCE(tracked_from_day, ${epoch}), ${epoch})
            WHERE id = ANY(${sql.param(batch)}::int[]) AND (tracked_from_day IS NULL OR tracked_from_day > ${epoch})`
      )
    }
  }

  /** Metadata for tokens that have been read successfully. */
  async tokens(chainId: number, addresses: string[]): Promise<Map<string, TokenInfo>> {
    const result = new Map<string, TokenInfo>()
    for (const batch of chunk([...new Set(addresses)], LOOKUP_CHUNK)) {
      const rows = await executeSql<{ id: number; address: string; decimals: number | null; symbol: string | null }>(
        this.connection,
        sql`SELECT id, address, decimals, symbol FROM dex.tokens
            WHERE chain_id = ${chainId} AND meta_read AND address = ANY(${sql.param(batch)}::text[])`
      )
      for (const row of rows.rows) {
        result.set(row.address, { address: row.address, decimals: row.decimals, symbol: row.symbol })
        this.tokenIdCache.set(chainKey(chainId, row.address), row.id)
        this.tokenAddressCache.set(row.id, row.address)
      }
    }
    return result
  }

  async upsertTokens(chainId: number, tokens: TokenInfo[]): Promise<void> {
    for (const rows of chunk(tokens, INSERT_CHUNK)) {
      const values = rows.map(
        (token) => sql`(${chainId}, ${token.address}, ${token.symbol}, ${token.decimals}::smallint, true)`
      )
      await executeSql(
        this.connection,
        sql`INSERT INTO dex.tokens (chain_id, address, symbol, decimals, meta_read) VALUES ${sql.join(values, sql`, `)}
            ON CONFLICT (chain_id, address) DO UPDATE SET symbol = excluded.symbol, decimals = excluded.decimals, meta_read = true`
      )
    }
  }

  async getDay(chainId: number, day: string) {
    const rows = await this.db
      .select()
      .from(dexDays)
      .where(and(eq(dexDays.chainId, chainId), eq(dexDays.day, day)))
    return rows[0] ?? null
  }

  async upsertDay(row: DayRow): Promise<void> {
    await this.db
      .insert(dexDays)
      .values(row)
      .onConflictDoUpdate({
        target: [dexDays.chainId, dexDays.day],
        set: {
          closeBlock: row.closeBlock,
          closeTimestamp: row.closeTimestamp,
          firstBlock: row.firstBlock,
          stats: row.stats,
          completedAt: row.completedAt ?? null
        }
      })
  }

  async days(chainId: number, from: string, to: string) {
    return this.db
      .select()
      .from(dexDays)
      .where(and(eq(dexDays.chainId, chainId), gte(dexDays.day, from), lt(dexDays.day, to)))
  }

  /** Replaces one UTC day of bars for a chain. */
  async replaceBars(chainId: number, dayStart: number, rows: BarRow[]): Promise<void> {
    const fromHour = dayStart / 3600
    await executeSql(
      this.connection,
      sql`DELETE FROM dex.hourly_bars b USING dex.pools p
          WHERE p.id = b.pool AND p.chain_id = ${chainId} AND b.hour >= ${fromHour} AND b.hour < ${fromHour + 24}`
    )
    const pools = await this.poolIds(
      chainId,
      rows.map((row) => row.poolId)
    )
    const tokens = await this.tokenIds(
      chainId,
      rows.flatMap((row) => [row.token, row.quote])
    )
    const values = rows
      .filter((row) => pools.has(row.poolId))
      .map((row) => ({
        pool: pools.get(row.poolId) as number,
        token: tokens.get(row.token) as number,
        quote: tokens.get(row.quote) as number,
        hour: row.hour / 3600,
        volumeToken: row.volumeToken,
        volumeQuote: row.volumeQuote,
        tradeCount: row.tradeCount,
        droppedCount: row.droppedCount,
        lastPrice: row.lastPrice
      }))
    for (const batch of chunk(values, INSERT_CHUNK)) await this.db.insert(dexHourlyBars).values(batch)
  }

  /**
   * Median of the daily VWAPs per pool pair over [fromSeconds, toSeconds), the
   * reference for the 7-day median filter, for the given pools.
   */
  async pairMedianVwaps(chainId: number, fromSeconds: number, toSeconds: number, poolKeys: string[]) {
    const pools = await this.poolIds(chainId, poolKeys)
    const rows: Array<{ poolId: string; token: string; quote: string; median: number }> = []
    for (const ids of chunk([...pools.values()], LOOKUP_CHUNK)) {
      const result = await executeSql<{ pool: number; token: number; quote: number; median: number }>(
        this.connection,
        sql`SELECT pool, token, quote, percentile_cont(0.5) WITHIN GROUP (ORDER BY vwap) AS median
            FROM (
              SELECT pool, token, quote, hour / 24 AS day, sum(volume_quote) / NULLIF(sum(volume_token), 0) AS vwap
              FROM dex.hourly_bars
              WHERE hour >= ${fromSeconds / 3600} AND hour < ${toSeconds / 3600}
                AND pool = ANY(${sql.param(ids)}::int[]) AND volume_token > 0
              GROUP BY 1, 2, 3, 4
            ) AS daily
            WHERE vwap > 0
            GROUP BY 1, 2, 3`
      )
      const addresses = await this.tokenAddresses(result.rows.flatMap((row) => [row.token, row.quote]))
      for (const row of result.rows) {
        rows.push({
          poolId: this.poolKeyCache.get(row.pool) as string,
          token: addresses.get(row.token) as string,
          quote: addresses.get(row.quote) as string,
          median: Number(row.median)
        })
      }
    }
    return rows
  }

  /** Pool keys with trades in [fromSeconds, toSeconds). */
  async activePoolIds(chainId: number, fromSeconds: number, toSeconds: number): Promise<string[]> {
    const result = await executeSql<{ pool_key: string; id: number }>(
      this.connection,
      sql`SELECT p.pool_key, p.id FROM dex.pools p
          WHERE p.chain_id = ${chainId} AND p.id IN (
            SELECT DISTINCT pool FROM dex.hourly_bars WHERE hour >= ${fromSeconds / 3600} AND hour < ${toSeconds / 3600})`
    )
    for (const row of result.rows) {
      this.poolIdCache.set(chainKey(chainId, row.pool_key), row.id)
      this.poolKeyCache.set(row.id, row.pool_key)
    }
    return result.rows.map((row) => row.pool_key)
  }

  /** Depth and state hash of every pool read at the given day's close. */
  async poolDaySummaries(chainId: number, day: string) {
    const result = await executeSql<{ pool_key: string; liquidity_usd: number | null; state_hash: string }>(
      this.connection,
      sql`SELECT p.pool_key, d.liquidity_usd, d.state_hash::text AS state_hash
          FROM dex.pool_days d JOIN dex.pools p ON p.id = d.pool
          WHERE d.day = ${epochDay(day)} AND p.chain_id = ${chainId}`
    )
    return result.rows.map((row) => ({
      poolId: row.pool_key,
      liquidityUsd: row.liquidity_usd === null ? null : Number(row.liquidity_usd),
      stateHash: BigInt(row.state_hash)
    }))
  }

  /** Replaces a day's pool_days rows and the pool_states rows of pools whose state changed. */
  async replacePoolDays(chainId: number, day: string, rows: PoolDayRow[]): Promise<void> {
    const epoch = epochDay(day)
    await executeSql(
      this.connection,
      sql`DELETE FROM dex.pool_days d USING dex.pools p WHERE p.id = d.pool AND p.chain_id = ${chainId} AND d.day = ${epoch}`
    )
    await executeSql(
      this.connection,
      sql`DELETE FROM dex.pool_states s USING dex.pools p WHERE p.id = s.pool AND p.chain_id = ${chainId} AND s.day = ${epoch}`
    )
    const pools = await this.poolIds(
      chainId,
      rows.map((row) => row.poolId)
    )
    const tokens = await this.tokenIds(
      chainId,
      rows.flatMap((row) => row.spot.flatMap((quote) => [quote.token, quote.quote]))
    )
    const known = rows.filter((row) => pools.has(row.poolId))
    for (const batch of chunk(known, INSERT_CHUNK)) {
      await this.db.insert(dexPoolDays).values(
        batch.map((row) => ({
          pool: pools.get(row.poolId) as number,
          day: epoch,
          liquidityUsd: row.liquidityUsd,
          stateHash: row.stateHash
        }))
      )
    }
    for (const batch of chunk(
      known.filter((row) => row.changed),
      INSERT_CHUNK
    )) {
      await this.db.insert(dexPoolStates).values(
        batch.map((row) => ({
          pool: pools.get(row.poolId) as number,
          day: epoch,
          block: row.block,
          balances: row.balances,
          spot: row.spot.flatMap((quote) => [
            tokens.get(quote.token) as number,
            tokens.get(quote.quote) as number,
            quote.price
          ])
        }))
      )
    }
  }

  async replaceDailyPrices(chainId: number, day: string, rows: DailyPriceRow[]): Promise<void> {
    const epoch = epochDay(day)
    await executeSql(
      this.connection,
      sql`DELETE FROM dex.daily_prices d USING dex.tokens t WHERE t.id = d.token AND t.chain_id = ${chainId} AND d.day = ${epoch}`
    )
    const tokens = await this.tokenIds(
      chainId,
      rows.map((row) => row.token)
    )
    const pools = await this.poolIds(
      chainId,
      rows.flatMap((row) => row.sourcePools)
    )
    for (const batch of chunk(rows, INSERT_CHUNK)) {
      await this.db.insert(dexDailyPrices).values(
        batch.map((row) => ({
          token: tokens.get(row.token) as number,
          day: epoch,
          price: row.price,
          confidence: row.confidence,
          liquidityUsd: row.liquidityUsd,
          volumeUsd: row.volumeUsd,
          method: PRICE_METHODS.indexOf(row.method),
          hops: row.hops,
          candidates: Math.min(row.candidates, 32_767),
          keptCandidates: Math.min(row.keptCandidates, 32_767),
          sourcePools: row.sourcePools
            .map((key) => pools.get(key))
            .filter((id): id is number => id !== undefined)
            .slice(0, 8),
          dexPrice: row.dexPrice,
          factors: row.factors
        }))
      )
    }
  }

  /** Lean price rows for a chain and day range, read one day at a time. */
  async dailyPricesBetween(chainId: number, from: string, to: string) {
    const rows: Array<{
      token: string
      day: string
      timestamp: number
      price: number
      confidence: number
      liquidityUsd: number | null
      method: PriceMethod
      hops: number
      dexPrice: number | null
    }> = []
    for (let day = from; day < to; day = nextDay(day)) {
      const epoch = epochDay(day)
      const result = await executeSql<{
        address: string
        price: number
        confidence: number
        liquidity_usd: number | null
        method: number
        hops: number
        dex_price: number | null
      }>(
        this.connection,
        sql`SELECT t.address, d.price, d.confidence, d.liquidity_usd, d.method, d.hops, d.dex_price
            FROM dex.daily_prices d JOIN dex.tokens t ON t.id = d.token
            WHERE t.chain_id = ${chainId} AND d.day = ${epoch}`
      )
      for (const row of result.rows) {
        rows.push({
          token: row.address,
          day,
          timestamp: (epoch + 1) * DAY - 1,
          price: Number(row.price),
          confidence: Number(row.confidence),
          liquidityUsd: row.liquidity_usd === null ? null : Number(row.liquidity_usd),
          method: PRICE_METHODS[row.method],
          hops: row.hops,
          dexPrice: row.dex_price === null ? null : Number(row.dex_price)
        })
      }
    }
    return rows
  }

  /** Price per token address for one day. */
  async dailyPrices(chainId: number, day: string): Promise<Map<string, number>> {
    const rows = await this.dailyPricesBetween(chainId, day, nextDay(day))
    return new Map(rows.map((row) => [row.token, row.price]))
  }

  /** On-disk size per dex table (heap + indexes + toast). */
  async tableSizes(): Promise<Record<string, number>> {
    const result = await executeSql<{ name: string; bytes: string }>(
      this.connection,
      sql`SELECT c.relname AS name, pg_total_relation_size(c.oid)::text AS bytes
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'dex' AND c.relkind = 'r'`
    )
    return Object.fromEntries(result.rows.map((row) => [row.name, Number(row.bytes)]))
  }

  /** Average on-disk bytes per row (heap + indexes) for each dex table, from planner statistics. */
  async bytesPerRow(): Promise<Record<string, number>> {
    const result = await executeSql<{ name: string; bytes: string; n: string }>(
      this.connection,
      sql`SELECT c.relname AS name, pg_total_relation_size(c.oid)::text AS bytes, GREATEST(c.reltuples, 1)::bigint::text AS n
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'dex' AND c.relkind = 'r'`
    )
    return Object.fromEntries(result.rows.map((row) => [row.name, Number(row.bytes) / Number(row.n)]))
  }

  /** Row counts per table for a chain and day range. */
  async rowCounts(chainId: number, from: string, to: string): Promise<Record<string, number>> {
    const fromDay = epochDay(from)
    const toDay = epochDay(to)
    const result = await executeSql<Record<string, string>>(
      this.connection,
      sql`SELECT
            (SELECT count(*) FROM dex.hourly_bars b JOIN dex.pools p ON p.id = b.pool
              WHERE p.chain_id = ${chainId} AND b.hour >= ${fromDay * 24} AND b.hour < ${toDay * 24})::text AS bars,
            (SELECT count(*) FROM dex.pool_days d JOIN dex.pools p ON p.id = d.pool
              WHERE p.chain_id = ${chainId} AND d.day >= ${fromDay} AND d.day < ${toDay})::text AS pool_days,
            (SELECT count(*) FROM dex.pool_states s JOIN dex.pools p ON p.id = s.pool
              WHERE p.chain_id = ${chainId} AND s.day >= ${fromDay} AND s.day < ${toDay})::text AS states,
            (SELECT count(*) FROM dex.daily_prices d JOIN dex.tokens t ON t.id = d.token
              WHERE t.chain_id = ${chainId} AND d.day >= ${fromDay} AND d.day < ${toDay})::text AS prices`
    )
    const row = result.rows[0] ?? {}
    return {
      hourlyBars: Number(row.bars ?? 0),
      poolDays: Number(row.pool_days ?? 0),
      poolStates: Number(row.states ?? 0),
      dailyPrices: Number(row.prices ?? 0)
    }
  }
  /** Per-month coverage and cost from the stored day stats (completed days only). */
  async monthlyCoverage(
    chainId: number
  ): Promise<
    Array<{ month: string; days: number; priced: number; confident: number; rpc: number; ms: number; logs: number }>
  > {
    const result = await executeSql<Record<string, string>>(
      this.connection,
      sql`SELECT to_char(day, 'YYYY-MM') AS month, count(*)::text AS days,
            avg(COALESCE((stats->>'pricedTokens')::int, 0))::text AS priced,
            avg(COALESCE((stats->>'confidentTokens')::int, 0))::text AS confident,
            sum(COALESCE((stats->'rpc'->>'total')::bigint, 0))::text AS rpc,
            sum((SELECT COALESCE(sum(value::numeric), 0) FROM jsonb_each_text(COALESCE(stats->'ms', '{}'::jsonb))))::text AS ms,
            sum(COALESCE((stats->>'logs')::bigint, 0))::text AS logs
          FROM dex.days WHERE chain_id = ${chainId} AND completed_at IS NOT NULL
          GROUP BY 1 ORDER BY 1`
    )
    return result.rows.map((row) => ({
      month: row.month,
      days: Number(row.days),
      priced: Number(row.priced),
      confident: Number(row.confident),
      rpc: Number(row.rpc),
      ms: Number(row.ms),
      logs: Number(row.logs)
    }))
  }

  /** Completed day indexes (epoch days) for a chain. */
  async completedDays(chainId: number): Promise<number[]> {
    const result = await executeSql<{ d: string }>(
      this.connection,
      sql`SELECT (extract(epoch FROM day) / 86400)::int::text AS d FROM dex.days
          WHERE chain_id = ${chainId} AND completed_at IS NOT NULL ORDER BY day`
    )
    return result.rows.map((row) => Number(row.d))
  }

  /** Stored close (price, confidence) for each (token, epoch day) key that has one. */
  async closesAt(
    chainId: number,
    keys: Array<[string, number]>
  ): Promise<Map<string, { price: number; confidence: number }>> {
    const found = new Map<string, { price: number; confidence: number }>()
    for (const batch of chunk(keys, LOOKUP_CHUNK)) {
      const values = sql.join(
        batch.map(([token, day]) => sql`(${token.toLowerCase()}::text, ${day}::int)`),
        sql`, `
      )
      const result = await executeSql<{ address: string; day: number; price: number; confidence: number }>(
        this.connection,
        sql`WITH k(address, day) AS (VALUES ${values})
            SELECT k.address, k.day, d.price, d.confidence FROM k
            JOIN dex.tokens t ON t.chain_id = ${chainId} AND t.address = k.address
            JOIN dex.daily_prices d ON d.token = t.id AND d.day = k.day`
      )
      for (const row of result.rows)
        found.set(`${row.address}:${row.day}`, { price: Number(row.price), confidence: Number(row.confidence) })
    }
    return found
  }

  /** One day's anchors plus its deepest DEX-priced tokens, for sampled accuracy checks. */
  async sampleDay(
    chainId: number,
    day: number,
    top: number
  ): Promise<
    Array<{
      token: string
      symbol: string | null
      price: number
      confidence: number
      method: PriceMethod
      dexPrice: number | null
      liquidityUsd: number | null
    }>
  > {
    const result = await executeSql<{
      address: string
      symbol: string | null
      price: number
      confidence: number
      method: number
      dex_price: number | null
      liquidity_usd: number | null
    }>(
      this.connection,
      sql`(SELECT t.address, t.symbol, d.price, d.confidence, d.method, d.dex_price, d.liquidity_usd
             FROM dex.daily_prices d JOIN dex.tokens t ON t.id = d.token
            WHERE t.chain_id = ${chainId} AND d.day = ${day} AND d.method IN (1, 2)
            ORDER BY d.liquidity_usd DESC NULLS LAST LIMIT ${top})
          UNION ALL
          (SELECT t.address, t.symbol, d.price, d.confidence, d.method, d.dex_price, d.liquidity_usd
             FROM dex.daily_prices d JOIN dex.tokens t ON t.id = d.token
            WHERE t.chain_id = ${chainId} AND d.day = ${day} AND d.method IN (0, 3))`
    )
    return result.rows.map((row) => ({
      token: row.address,
      symbol: row.symbol,
      price: Number(row.price),
      confidence: Number(row.confidence),
      method: PRICE_METHODS[row.method],
      dexPrice: row.dex_price === null ? null : Number(row.dex_price),
      liquidityUsd: row.liquidity_usd === null ? null : Number(row.liquidity_usd)
    }))
  }

  /** Pools and tokens a chain holds (one-time discovery tables). */
  async chainDirectory(chainId: number): Promise<{ pools: number; tokens: number }> {
    const result = await executeSql<{ pools: string; tokens: string }>(
      this.connection,
      sql`SELECT (SELECT count(*) FROM dex.pools WHERE chain_id = ${chainId})::text AS pools,
                 (SELECT count(*) FROM dex.tokens WHERE chain_id = ${chainId})::text AS tokens`
    )
    return { pools: Number(result.rows[0]?.pools ?? 0), tokens: Number(result.rows[0]?.tokens ?? 0) }
  }
}
