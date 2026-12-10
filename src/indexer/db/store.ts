import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { type DatabaseConnection, database, executeSql } from '../../db/orm'
import { chunk } from '../../utils/collections'
import type { DexKind } from '../config'
import type { PoolRecord, TokenInfo } from '../dex/types'
import { dexCheckpoints, dexDailyPrices, dexDays, dexHourlyBars, dexPoolStates, dexPools, dexTokens } from './schema'

const INSERT_CHUNK = 1_000

export type BarRow = typeof dexHourlyBars.$inferInsert
export type PoolStateRow = typeof dexPoolStates.$inferInsert
export type DailyPriceRow = typeof dexDailyPrices.$inferInsert
export type DayRow = typeof dexDays.$inferInsert

/** All indexer persistence. Every write is an upsert or a delete-then-insert of one day, so re-runs are idempotent. */
export class IndexerStore {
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

  /**
   * Upserts pools. Token lists merge (Balancer registers tokens in a separate
   * event), and meta merges key-wise so a later link step can add fields.
   */
  async upsertPools(pools: PoolRecord[]): Promise<void> {
    const deduped = new Map<string, PoolRecord>()
    for (const pool of pools) {
      const existing = deduped.get(pool.poolId)
      deduped.set(
        pool.poolId,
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
    for (const rows of chunk([...deduped.values()], INSERT_CHUNK)) {
      await this.db
        .insert(dexPools)
        .values(
          rows.map((pool) => ({
            chainId: pool.chainId,
            poolId: pool.poolId,
            address: pool.address,
            source: pool.source,
            kind: pool.kind,
            tokens: pool.tokens,
            feePpm: pool.feePpm,
            createdBlock: pool.createdBlock,
            meta: pool.meta
          }))
        )
        .onConflictDoUpdate({
          target: [dexPools.chainId, dexPools.poolId],
          set: {
            tokens: sql`ARRAY(SELECT t FROM (SELECT t, min(o) AS o FROM unnest(${dexPools.tokens} || excluded.tokens) WITH ORDINALITY AS u(t, o) GROUP BY t) AS s ORDER BY o)`,
            meta: sql`${dexPools.meta} || excluded.meta`,
            feePpm: sql`COALESCE(excluded.fee_ppm, ${dexPools.feePpm})`,
            createdBlock: sql`LEAST(${dexPools.createdBlock}, excluded.created_block)`
          }
        })
    }
  }

  async poolsByKind(chainId: number, kind: DexKind): Promise<PoolRecord[]> {
    const rows = await this.db
      .select()
      .from(dexPools)
      .where(and(eq(dexPools.chainId, chainId), eq(dexPools.kind, kind)))
    return rows.map(toPoolRecord)
  }

  async poolsById(chainId: number, poolIds: string[]): Promise<PoolRecord[]> {
    const result: PoolRecord[] = []
    for (const ids of chunk([...new Set(poolIds)], 5_000)) {
      const rows = await this.db
        .select()
        .from(dexPools)
        .where(and(eq(dexPools.chainId, chainId), inArray(dexPools.poolId, ids)))
      result.push(...rows.map(toPoolRecord))
    }
    return result
  }

  async poolsWithTokens(chainId: number, tokens: string[]): Promise<PoolRecord[]> {
    if (tokens.length === 0) return []
    const rows = await this.db
      .select()
      .from(dexPools)
      .where(and(eq(dexPools.chainId, chainId), sql`${dexPools.tokens} && ${sql.param(tokens)}::text[]`))
    return rows.map(toPoolRecord)
  }

  /** Which of `tokens` appear in any discovered pool (returns only the matching tokens). */
  async tokensInPools(chainId: number, tokens: string[]): Promise<Set<string>> {
    const found = new Set<string>()
    for (const batch of chunk([...new Set(tokens)], 2_000)) {
      const result = await executeSql<{ token: string }>(
        this.connection,
        sql`SELECT DISTINCT t AS token FROM dex.pools, unnest(tokens) AS t
            WHERE chain_id = ${chainId} AND tokens && ${sql.param(batch)}::text[] AND t = ANY(${sql.param(batch)}::text[])`
      )
      for (const row of result.rows) found.add(row.token)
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

  async tokens(chainId: number, addresses: string[]): Promise<Map<string, TokenInfo>> {
    const result = new Map<string, TokenInfo>()
    for (const batch of chunk([...new Set(addresses)], 5_000)) {
      const rows = await this.db
        .select()
        .from(dexTokens)
        .where(and(eq(dexTokens.chainId, chainId), inArray(dexTokens.address, batch)))
      for (const row of rows)
        result.set(row.address, { address: row.address, decimals: row.decimals, symbol: row.symbol })
    }
    return result
  }

  async upsertTokens(chainId: number, tokens: TokenInfo[]): Promise<void> {
    for (const rows of chunk(tokens, INSERT_CHUNK)) {
      await this.db
        .insert(dexTokens)
        .values(
          rows.map((token) => ({ chainId, address: token.address, symbol: token.symbol, decimals: token.decimals }))
        )
        .onConflictDoUpdate({
          target: [dexTokens.chainId, dexTokens.address],
          set: { symbol: sql`excluded.symbol`, decimals: sql`excluded.decimals`, updatedAt: sql`now()` }
        })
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

  /** Replaces one UTC day of bars. */
  async replaceBars(chainId: number, dayStartIso: string, dayEndIso: string, rows: BarRow[]): Promise<void> {
    await this.db
      .delete(dexHourlyBars)
      .where(
        and(eq(dexHourlyBars.chainId, chainId), gte(dexHourlyBars.hour, dayStartIso), lt(dexHourlyBars.hour, dayEndIso))
      )
    for (const batch of chunk(rows, INSERT_CHUNK)) await this.db.insert(dexHourlyBars).values(batch)
  }

  async barsBetween(chainId: number, fromIso: string, toIso: string, poolIds?: string[]) {
    const conditions = [
      eq(dexHourlyBars.chainId, chainId),
      gte(dexHourlyBars.hour, fromIso),
      lt(dexHourlyBars.hour, toIso)
    ]
    if (poolIds) conditions.push(inArray(dexHourlyBars.poolId, poolIds))
    return this.db
      .select()
      .from(dexHourlyBars)
      .where(and(...conditions))
  }

  /**
   * Median of the daily VWAPs per pool pair over [fromIso, toIso), the
   * reference for the 7-day median filter. Restricted to `poolIds` and
   * computed in SQL so the result stays one row per pair.
   */
  async pairMedianVwaps(chainId: number, fromIso: string, toIso: string, poolIds: string[]) {
    const rows: Array<{ pool_id: string; token: string; quote: string; median: number }> = []
    for (const ids of chunk([...new Set(poolIds)], 5_000)) {
      const result = await executeSql<{ pool_id: string; token: string; quote: string; median: number }>(
        this.connection,
        sql`SELECT pool_id, token, quote, percentile_cont(0.5) WITHIN GROUP (ORDER BY vwap) AS median
            FROM (
              SELECT pool_id, token, quote, date_trunc('day', hour) AS day,
                     sum(volume_quote) / NULLIF(sum(volume_token), 0) AS vwap
              FROM dex.hourly_bars
              WHERE chain_id = ${chainId} AND hour >= ${fromIso}::timestamptz AND hour < ${toIso}::timestamptz
                AND pool_id = ANY(${sql.param(ids)}::text[]) AND volume_token > 0
              GROUP BY 1, 2, 3, 4
            ) AS daily
            WHERE vwap > 0
            GROUP BY 1, 2, 3`
      )
      rows.push(...result.rows)
    }
    return rows
  }

  async activePoolIds(chainId: number, fromIso: string, toIso: string): Promise<string[]> {
    const result = await executeSql<{ pool_id: string }>(
      this.connection,
      sql`SELECT DISTINCT pool_id FROM dex.hourly_bars
          WHERE chain_id = ${chainId} AND hour >= ${fromIso}::timestamptz AND hour < ${toIso}::timestamptz`
    )
    return result.rows.map((row) => row.pool_id)
  }

  /** Only what the next day needs: TVL and state hash (large JSON columns stay in the database). */
  async poolStateSummaries(chainId: number, day: string) {
    return this.db
      .select({
        poolId: dexPoolStates.poolId,
        liquidityUsd: dexPoolStates.liquidityUsd,
        stateHash: dexPoolStates.stateHash
      })
      .from(dexPoolStates)
      .where(and(eq(dexPoolStates.chainId, chainId), eq(dexPoolStates.day, day)))
  }

  async poolStates(chainId: number, day: string, poolIds?: string[]) {
    const conditions = [eq(dexPoolStates.chainId, chainId), eq(dexPoolStates.day, day)]
    if (poolIds) conditions.push(inArray(dexPoolStates.poolId, poolIds))
    return this.db
      .select()
      .from(dexPoolStates)
      .where(and(...conditions))
  }

  async replacePoolStates(chainId: number, day: string, rows: PoolStateRow[]): Promise<void> {
    await this.db.delete(dexPoolStates).where(and(eq(dexPoolStates.chainId, chainId), eq(dexPoolStates.day, day)))
    for (const batch of chunk(rows, INSERT_CHUNK)) await this.db.insert(dexPoolStates).values(batch)
  }

  async replaceDailyPrices(chainId: number, day: string, rows: DailyPriceRow[]): Promise<void> {
    await this.db.delete(dexDailyPrices).where(and(eq(dexDailyPrices.chainId, chainId), eq(dexDailyPrices.day, day)))
    for (const batch of chunk(rows, INSERT_CHUNK)) await this.db.insert(dexDailyPrices).values(batch)
  }

  async dailyPrices(chainId: number, day: string) {
    return this.db
      .select()
      .from(dexDailyPrices)
      .where(and(eq(dexDailyPrices.chainId, chainId), eq(dexDailyPrices.day, day)))
  }

  /** Price rows without the JSON/array columns, read one day at a time to keep each response small. */
  async dailyPricesBetween(chainId: number, from: string, to: string) {
    const rows = []
    for (let day = from; day < to; day = nextDay(day)) {
      rows.push(
        ...(await this.db
          .select({
            token: dexDailyPrices.token,
            day: dexDailyPrices.day,
            timestamp: dexDailyPrices.timestamp,
            price: dexDailyPrices.price,
            confidence: dexDailyPrices.confidence,
            liquidityUsd: dexDailyPrices.liquidityUsd,
            method: dexDailyPrices.method,
            hops: dexDailyPrices.hops,
            dexPrice: dexDailyPrices.dexPrice
          })
          .from(dexDailyPrices)
          .where(and(eq(dexDailyPrices.chainId, chainId), eq(dexDailyPrices.day, day))))
      )
    }
    return rows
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

  async rowCounts(chainId: number, from: string, to: string): Promise<Record<string, number>> {
    const result = await executeSql<{ bars: string; states: string; prices: string }>(
      this.connection,
      sql`SELECT
            (SELECT count(*) FROM dex.hourly_bars WHERE chain_id = ${chainId} AND hour >= ${from}::timestamptz AND hour < ${to}::timestamptz)::text AS bars,
            (SELECT count(*) FROM dex.pool_states WHERE chain_id = ${chainId} AND day >= ${from}::date AND day < ${to}::date)::text AS states,
            (SELECT count(*) FROM dex.daily_prices WHERE chain_id = ${chainId} AND day >= ${from}::date AND day < ${to}::date)::text AS prices`
    )
    const row = result.rows[0]
    return {
      hourlyBars: Number(row?.bars ?? 0),
      poolStates: Number(row?.states ?? 0),
      dailyPrices: Number(row?.prices ?? 0)
    }
  }
}

function nextDay(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
}

function toPoolRecord(row: typeof dexPools.$inferSelect): PoolRecord {
  return {
    chainId: row.chainId,
    poolId: row.poolId,
    address: row.address,
    source: row.source,
    kind: row.kind as DexKind,
    tokens: row.tokens,
    feePpm: row.feePpm,
    createdBlock: row.createdBlock,
    meta: (row.meta ?? {}) as Record<string, unknown>
  }
}
