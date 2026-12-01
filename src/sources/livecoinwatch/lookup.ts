import type { LiveCoinWatchClient } from '../../clients/livecoinwatch'
import { ApiError } from '../../http/errors'

/**
 * LiveCoinWatch platform codes for the chains this service supports, taken
 * from the platform codes LiveCoinWatch publishes with each coin's contract
 * list. Katana (747474) has no LiveCoinWatch platform, so it is not supported.
 */
export const LIVECOINWATCH_PLATFORMS: Readonly<Record<number, string>> = {
  1: 'ETH',
  10: 'OPTIMISM',
  100: 'XDAI',
  137: 'POLYGONPOS',
  146: 'SONIC',
  250: 'FTM',
  999: 'HYPERLIQUID',
  4663: 'ROBINHOOD',
  8453: 'BASE',
  42161: 'ARBI',
  80094: 'BERACHAIN'
}

export function livecoinwatchPlatform(chainId: number): string | undefined {
  return Object.hasOwn(LIVECOINWATCH_PLATFORMS, chainId) ? LIVECOINWATCH_PLATFORMS[chainId] : undefined
}

/** A spot rate is reused for one minute, matching the spot route's edge TTL. */
export const SPOT_RATE_TTL_MS = 60_000
/** A contract's coin code is stable; it only needs an occasional refresh. */
export const CODE_TTL_MS = 24 * 60 * 60 * 1000
/**
 * An unlisted contract is not re-checked for a day. Most tokens that reach this
 * last market fallback are unlisted Yearn vault tokens, and a contract rarely
 * becomes listed, so a day keeps misses to one credit per token per isolate.
 */
export const MISSING_TTL_MS = 24 * 60 * 60 * 1000
const MAX_ENTRIES = 2_048

export type ContractLookup =
  | { found: true; code: string; rate: number | null; fetchedAt: number }
  | { found: false; fetchedAt: number }

// Module-level so spot and historical sources share credits spent within an
// isolate. Failed lookups are never cached: they stay retryable.
const lookups = new Map<string, ContractLookup>()
const inflight = new Map<string, Promise<ContractLookup>>()

function remember(key: string, value: ContractLookup): void {
  lookups.delete(key)
  lookups.set(key, value)
  while (lookups.size > MAX_ENTRIES) {
    const oldest = lookups.keys().next().value
    if (oldest === undefined) break
    lookups.delete(oldest)
  }
}

/** Test hook: forget every cached lookup. */
export function clearLiveCoinWatchLookups(): void {
  lookups.clear()
  inflight.clear()
}

export interface LookupOptions {
  /** Maximum age of a cached positive lookup before it is fetched again. */
  maxAgeMs: number
  now?: () => number
  signal?: AbortSignal
}

/**
 * Resolves a contract to its LiveCoinWatch coin (one credit when not cached).
 * A 400 "Unknown or inactive coin address.", a 404 or a payload without a coin
 * code is a successful "not listed" answer and is cached; transport, 429 and 5xx failures throw and are not cached.
 */
export async function lookupContract(
  client: LiveCoinWatchClient,
  platform: string,
  address: string,
  options: LookupOptions
): Promise<ContractLookup> {
  const now = options.now ?? Date.now
  const key = `${platform}:${address}`
  const cached = lookups.get(key)
  if (cached) {
    const ttl = cached.found ? options.maxAgeMs : MISSING_TTL_MS
    if (now() - cached.fetchedAt < ttl) return cached
  }

  const pending = inflight.get(key)
  if (pending) return pending

  const request = (async (): Promise<ContractLookup> => {
    try {
      const coin = await client.coinByContract(platform, address, options.signal)
      const code = typeof coin?.code === 'string' && coin.code.trim() !== '' ? coin.code : null
      const result: ContractLookup = code
        ? { found: true, code, rate: typeof coin.rate === 'number' ? coin.rate : null, fetchedAt: now() }
        : { found: false, fetchedAt: now() }
      remember(key, result)
      return result
    } catch (error) {
      if (error instanceof ApiError && error.code === 'NOT_FOUND') {
        const result: ContractLookup = { found: false, fetchedAt: now() }
        remember(key, result)
        return result
      }
      throw error
    }
  })()
  inflight.set(key, request)
  try {
    return await request
  } finally {
    inflight.delete(key)
  }
}

/**
 * Lowercase 0x address, or null for anything LiveCoinWatch cannot look up.
 * Contract matching is case-insensitive: checked live with lowercase,
 * EIP-55 and upper-case hex forms of the same contracts on several platforms.
 */
export function normalizeAddress(token: unknown): string | null {
  if (typeof token !== 'string') return null
  const address = token.toLowerCase()
  return /^0x[0-9a-f]{40}$/.test(address) ? address : null
}
