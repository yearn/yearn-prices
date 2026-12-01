import { LiveCoinWatchClient } from '../../clients/livecoinwatch'
import { ApiError } from '../../http/errors'
import { HistoricalPriceSourceBase } from '../base'
import type { HistoricalPriceResult } from '../types'
import { CODE_TTL_MS, livecoinwatchPlatform, lookupContract, normalizeAddress } from './lookup'

/**
 * A historical observation must be no more than six hours before its target,
 * the same bound the block-priced ypriceAPI source uses.
 */
export const LIVECOINWATCH_MAX_OBSERVATION_AGE_SECONDS = 6 * 60 * 60

const MAX_HISTORY_CACHE_ENTRIES = 1_024

/**
 * Historical prices from LiveCoinWatch. History is keyed by coin code, not by
 * contract, so a lookup costs one `/coins/contract` credit (cached for a day)
 * plus one `/coins/single/history` credit. The window asked for ends at the
 * target, and the returned price is the latest point at or before it, stamped
 * with that point's own time: the series resolution is whatever LCW returns.
 */
export class LiveCoinWatchHistoricalSource extends HistoricalPriceSourceBase {
  readonly name = 'livecoinwatch'
  readonly priority = 19

  private readonly history = new Map<string, HistoricalPriceResult | null>()

  constructor(
    private readonly client: LiveCoinWatchClient,
    private readonly now: () => number = Date.now
  ) {
    super()
  }

  supports(chainId: number): boolean {
    return livecoinwatchPlatform(chainId) !== undefined
  }

  async getHistoricalPrice(chainId: number, token: string, timestamp: number): Promise<HistoricalPriceResult | null> {
    const platform = livecoinwatchPlatform(chainId)
    const address = normalizeAddress(token)
    if (!platform || !address || !Number.isSafeInteger(timestamp) || timestamp <= 0) return null
    if (timestamp > Math.floor(this.now() / 1000)) return null

    const coin = await lookupContract(this.client, platform, address, { maxAgeMs: CODE_TTL_MS, now: this.now })
    if (!coin.found) return null

    const cacheKey = `${coin.code}:${timestamp}`
    if (this.history.has(cacheKey)) return this.history.get(cacheKey) ?? null

    const startMs = (timestamp - LIVECOINWATCH_MAX_OBSERVATION_AGE_SECONDS) * 1000
    const endMs = timestamp * 1000
    const payload = await this.client.coinHistory(coin.code, startMs, endMs)
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.history)) {
      // A malformed answer is not evidence that the price is missing.
      throw new ApiError('UNAVAILABLE', 'LiveCoinWatch returned a malformed history payload')
    }

    let best: HistoricalPriceResult | null = null
    for (const point of payload.history) {
      if (typeof point?.date !== 'number' || point.date < startMs || point.date > endMs) continue
      const observed = Math.floor(point.date / 1000)
      if (!this.isUsablePrice(point.rate, observed)) continue
      if (!best || observed > best.timestamp) {
        best = { price: point.rate as number, timestamp: observed, symbol: null, confidence: null }
      }
    }

    this.history.set(cacheKey, best)
    while (this.history.size > MAX_HISTORY_CACHE_ENTRIES) {
      const oldest = this.history.keys().next().value
      if (oldest === undefined) break
      this.history.delete(oldest)
    }
    return best
  }
}

export function createLiveCoinWatchHistoricalSource(apiKey: string, client = new LiveCoinWatchClient(apiKey)) {
  return new LiveCoinWatchHistoricalSource(client)
}
