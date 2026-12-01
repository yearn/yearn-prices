import type { Env } from '../../types'
import { createLiveCoinWatchHistoricalSource, LiveCoinWatchHistoricalSource } from './historical'
import { createLiveCoinWatchSpotSource, LiveCoinWatchSpotSource } from './spot'

export { LIVECOINWATCH_MAX_OBSERVATION_AGE_SECONDS } from './historical'
export { clearLiveCoinWatchLookups, LIVECOINWATCH_PLATFORMS, livecoinwatchPlatform } from './lookup'
export {
  createLiveCoinWatchHistoricalSource,
  createLiveCoinWatchSpotSource,
  LiveCoinWatchHistoricalSource,
  LiveCoinWatchSpotSource
}

function apiKey(env?: Env): string | undefined {
  return env?.LIVECOINWATCH_API_KEY?.trim() || undefined
}

/** The spot source, or undefined when `LIVECOINWATCH_API_KEY` is unset. */
export function createOptionalLiveCoinWatchSpotSource(env?: Env): LiveCoinWatchSpotSource | undefined {
  const key = apiKey(env)
  return key ? createLiveCoinWatchSpotSource(key) : undefined
}

/** The historical source, or undefined when `LIVECOINWATCH_API_KEY` is unset. */
export function createOptionalLiveCoinWatchHistoricalSource(env?: Env): LiveCoinWatchHistoricalSource | undefined {
  const key = apiKey(env)
  return key ? createLiveCoinWatchHistoricalSource(key) : undefined
}
