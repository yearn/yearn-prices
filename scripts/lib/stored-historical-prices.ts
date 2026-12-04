import { getBatchHistoricalPrices, type QueryExecutor } from '../../src/db/queries'
import type { RecursivePriceTarget, ResolvedPricePath } from '../../src/sources/onchain/types'
import { SOURCE_PRIORITY } from '../../src/types'
import { chunk } from '../../src/utils'
import { chainIdToName } from '../../src/utils/chains'

const key = (target: RecursivePriceTarget) => target.chainId + ':' + target.token.toLowerCase() + ':' + target.timestamp

/** Existing rows are accepted database prices. Their EOD storage key is not
 * represented as a newly observed provider timestamp; that limitation is explicit.
 * Rows from retired sources are skipped: graph validation refuses them as inputs,
 * so a current source has to price the token instead. */
export function storedHistoricalPrices(
  pool: QueryExecutor,
  options: {
    finalizedOnly?: boolean
    /** Targets whose stored rows must not be used, because this run re-prices them. */
    ignore?: (target: RecursivePriceTarget) => boolean
  } = {}
) {
  const cache = new Map<string, ResolvedPricePath | null>()
  return {
    get: (target: RecursivePriceTarget) => (options.ignore?.(target) ? null : (cache.get(key(target)) ?? null)),
    async prefetch(targets: RecursivePriceTarget[]) {
      const missing = [
        ...new Map(
          targets
            .filter((target) => !options.ignore?.(target) && !cache.has(key(target)))
            .map((target) => [key(target), target])
        ).values()
      ]
      for (const group of chunk(missing, 1000)) {
        const rows = await getBatchHistoricalPrices(
          pool,
          group.map((target) => ({
            chain: chainIdToName(target.chainId)!,
            token: target.token,
            timestamp: target.timestamp!
          })),
          undefined,
          options
        )
        for (const target of group) {
          const row = rows.find(
            (row) =>
              row.chain === chainIdToName(target.chainId) &&
              row.token.toLowerCase() === target.token.toLowerCase() &&
              row.timestamp === target.timestamp
          )
          cache.set(
            key(target),
            row && SOURCE_PRIORITY.includes(row.source) && Number.isFinite(row.price) && row.price > 0
              ? {
                  chainId: target.chainId,
                  token: target.token,
                  requestedTimestamp: target.timestamp,
                  observedTimestamp: row.timestamp,
                  priceUsd: row.price,
                  source: row.source,
                  symbol: row.symbol,
                  confidence: row.confidence,
                  adapter: 'stored-historical',
                  blockNumber: null,
                  inputs: [],
                  metadata: {
                    provenance: 'existing-token_prices-row',
                    storedTimestamp: row.timestamp,
                    providerObservationTimestamp: null
                  }
                }
              : null
          )
          if (cache.size > 32_000) cache.delete(cache.keys().next().value!)
        }
      }
    }
  }
}
