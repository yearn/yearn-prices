import { fetchJsonWithRetry, SharedCooldownRateLimiter } from './http-client'

const BASE_URL = 'https://api.livecoinwatch.com'
const LCW_ATTEMPT_TIMEOUT_MS = 4_000

// LiveCoinWatch bills one credit per request against a daily allowance
// (10,000 on the free key) that resets at UTC midnight. It documents no
// per-second limit, so this stays well under any plausible burst limit.
// A zero cooldown budget makes callers fail fast while the provider is
// cooling down, so the resolver moves on to the next source instead of waiting.
const sharedRateLimiter = new SharedCooldownRateLimiter(5, 1_000, 0)

/** Time until the daily credit reset; the shared limiter caps it at one hour. */
export function msUntilUtcMidnight(now = Date.now()): number {
  const next = new Date(now)
  next.setUTCHours(24, 0, 0, 0)
  return next.getTime() - now
}

/**
 * `/coins/contract` answers an unlisted contract with HTTP 400 and this
 * description. Other 400s, such as "Unknown platform code.", are configuration
 * errors and must not be cached as a token miss.
 */
export const UNKNOWN_COIN_ADDRESS = 'Unknown or inactive coin address.'

export function isUnknownCoinAddress(status: number, payload: unknown): boolean {
  if (status !== 400 || payload === null || typeof payload !== 'object') return false
  const error = (payload as { error?: { description?: unknown } }).error
  return typeof error?.description === 'string' && error.description.trim() === UNKNOWN_COIN_ADDRESS
}

export interface LiveCoinWatchCoin {
  code?: string
  rate?: number | null
}

export interface LiveCoinWatchHistoryPoint {
  date?: number
  rate?: number | null
}

export interface LiveCoinWatchHistory {
  code?: string
  history?: LiveCoinWatchHistoryPoint[]
}

/**
 * Thin client for the POST-only LiveCoinWatch API. Every call costs one credit,
 * so callers are expected to cache, and the client never retries a 429.
 */
export class LiveCoinWatchClient {
  constructor(
    private readonly apiKey: string,
    private readonly rateLimiter: SharedCooldownRateLimiter = sharedRateLimiter
  ) {}

  /** `/coins/contract`: the current USD rate of the coin a contract belongs to. */
  coinByContract(platform: string, address: string, signal?: AbortSignal): Promise<LiveCoinWatchCoin> {
    return this.post('/coins/contract', { currency: 'USD', platform, address, meta: false }, signal)
  }

  /** `/coins/single/history`: USD rates for a coin code over a millisecond window. */
  coinHistory(code: string, startMs: number, endMs: number, signal?: AbortSignal): Promise<LiveCoinWatchHistory> {
    return this.post(
      '/coins/single/history',
      { currency: 'USD', code, start: startMs, end: endMs, meta: false },
      signal
    )
  }

  private post<T>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return fetchJsonWithRetry<T>(`${BASE_URL}${path}`, {
      service: 'LiveCoinWatch',
      rateLimiter: this.rateLimiter,
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-api-key': this.apiKey },
      notFoundAsError: true,
      isNotFoundResponse: isUnknownCoinAddress,
      // A 429 is either a burst limit or an exhausted daily allowance. LCW
      // documents no Retry-After, so without one the shared gate closes until
      // the UTC-midnight reset, bounded by the one-hour operational ceiling.
      retryRateLimits: false,
      honorRetryAfter: true,
      defaultCooldownMs: msUntilUtcMidnight(),
      timeoutMs: LCW_ATTEMPT_TIMEOUT_MS,
      signal
    })
  }
}
