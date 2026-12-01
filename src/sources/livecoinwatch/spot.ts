import { LiveCoinWatchClient } from '../../clients/livecoinwatch'
import { nowUnix } from '../../utils'
import { SpotPriceSourceBase } from '../base'
import type { SpotPriceResult } from '../types'
import { livecoinwatchPlatform, lookupContract, normalizeAddress, SPOT_RATE_TTL_MS } from './lookup'

/**
 * Current prices from LiveCoinWatch `/coins/contract`, one credit per uncached
 * token. LiveCoinWatch is an aggregator of exchange markets, so it fills gaps
 * for listed tokens after Enso, DeFiLlama and Chainlink miss, and before
 * on-chain derivation.
 */
export class LiveCoinWatchSpotSource extends SpotPriceSourceBase {
  readonly name = 'livecoinwatch'
  readonly priority = 19

  constructor(
    private readonly client: LiveCoinWatchClient,
    private readonly now: () => number = Date.now
  ) {
    super()
  }

  supports(chainId: number): boolean {
    return livecoinwatchPlatform(chainId) !== undefined
  }

  async getSpotPrice(chainId: number, token: string, signal?: AbortSignal): Promise<SpotPriceResult | null> {
    const platform = livecoinwatchPlatform(chainId)
    const address = normalizeAddress(token)
    if (!platform || !address) return null

    const coin = await lookupContract(this.client, platform, address, {
      maxAgeMs: SPOT_RATE_TTL_MS,
      now: this.now,
      signal
    })
    if (!coin.found) return null

    // The rate carries no observation time. LiveCoinWatch refreshes every few
    // seconds, so the lookup time (at most one cache TTL old) is the honest one.
    const timestamp = Math.floor(coin.fetchedAt / 1000) || nowUnix()
    if (!this.isUsablePrice(coin.rate, timestamp)) return null

    return {
      price: coin.rate as number,
      timestamp,
      // A contract can resolve to its underlying coin (WETH resolves to ETH),
      // so the coin code is not the token's symbol.
      symbol: null,
      confidence: null
    }
  }
}

export function createLiveCoinWatchSpotSource(apiKey: string, client = new LiveCoinWatchClient(apiKey)) {
  return new LiveCoinWatchSpotSource(client)
}
