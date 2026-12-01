import { sql } from 'drizzle-orm'
import { createPool } from '../../db'
import { type DatabaseConnection, executeSql } from '../../db/orm'
import { normalizeToEndOfDay } from '../../utils/time'
import { HistoricalPriceSourceBase } from '../base'
import type { HistoricalPriceResult } from '../types'

const DAY = 86_400
const MAX_CACHED_DAYS = 512

export interface DexIndexerClose {
  price: number
  confidence: number
  symbol: string | null
  block: number
}

/** Reads the DEX indexer's daily closes (`dex.daily_prices`), one chain-day at a time. */
export class DexIndexerReader {
  private readonly days = new Map<string, Promise<Map<string, DexIndexerClose>>>()

  constructor(private readonly connection: DatabaseConnection) {}

  /** The close for `token` on the UTC day ending at `eodTimestamp`, or undefined. */
  async close(chainId: number, token: string, eodTimestamp: number): Promise<DexIndexerClose | undefined> {
    const day = Math.floor(eodTimestamp / DAY)
    const key = `${chainId}:${day}`
    let cached = this.days.get(key)
    if (!cached) {
      cached = this.load(chainId, day)
      this.days.set(key, cached)
      cached.catch(() => this.days.delete(key))
      if (this.days.size > MAX_CACHED_DAYS) {
        const oldest = this.days.keys().next().value
        if (oldest !== undefined) this.days.delete(oldest)
      }
    }
    return (await cached).get(token.toLowerCase())
  }

  private async load(chainId: number, day: number): Promise<Map<string, DexIndexerClose>> {
    const result = await executeSql<{
      address: string
      price: number
      confidence: number
      symbol: string | null
      close_block: string | null
    }>(
      this.connection,
      sql`SELECT t.address, p.price, p.confidence, t.symbol,
                 (SELECT d.close_block::text FROM dex.days d WHERE d.chain_id = ${chainId} AND d.day = ${new Date(day * DAY * 1000).toISOString().slice(0, 10)}::date) AS close_block
          FROM dex.daily_prices p JOIN dex.tokens t ON t.id = p.token
          WHERE t.chain_id = ${chainId} AND p.day = ${day}`
    )
    return new Map(
      result.rows.map((row) => [
        row.address,
        {
          price: Number(row.price),
          confidence: Number(row.confidence),
          symbol: row.symbol,
          block: Number(row.close_block ?? 0)
        }
      ])
    )
  }
}

export interface DexIndexerSourceOptions {
  /** Chains the indexer covers. */
  chains: ReadonlySet<number>
  /** Closes below this confidence are not returned (default 0.5). */
  minConfidence?: number
  priority?: number
}

/**
 * Historical source over the DEX indexer's daily closes. Offline only: it reads
 * the indexer database and is never registered in the Worker. Rows it produces
 * carry `source: 'dex-indexer'`, so they stay distinguishable from every other
 * provider. Only exact end-of-day requests are answered, because the indexer
 * stores closes only.
 */
export class DexIndexerHistoricalSource extends HistoricalPriceSourceBase {
  readonly name = 'dex-indexer'
  readonly priority: number
  private readonly minConfidence: number

  constructor(
    private readonly reader: DexIndexerReader,
    private readonly options: DexIndexerSourceOptions
  ) {
    super()
    this.priority = options.priority ?? 40
    this.minConfidence = options.minConfidence ?? 0.5
  }

  supports(chainId: number): boolean {
    return this.options.chains.has(chainId)
  }

  async getHistoricalPrice(chainId: number, token: string, timestamp: number): Promise<HistoricalPriceResult | null> {
    const eod = normalizeToEndOfDay(timestamp)
    if (eod !== timestamp) return null
    const close = await this.reader.close(chainId, token, eod)
    if (!close || close.confidence < this.minConfidence || !this.isUsablePrice(close.price, eod)) return null
    return {
      price: close.price,
      timestamp: eod,
      symbol: close.symbol,
      confidence: close.confidence,
      ...(close.block
        ? { evidence: { blockNumber: close.block, blockTimestamp: eod, observationEndpoint: 'dex.daily_prices' } }
        : {})
    }
  }
}

/** Builds the source from INDEXER_DATABASE_URL (the indexer's own database, never the service DB by default). */
export function createDexIndexerHistoricalSource(
  databaseUrl: string,
  options: DexIndexerSourceOptions
): { source: DexIndexerHistoricalSource; close: () => Promise<void> } {
  const pool = createPool(databaseUrl)
  return { source: new DexIndexerHistoricalSource(new DexIndexerReader(pool), options), close: () => pool.end() }
}
