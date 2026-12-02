import { type Hex, parseAbi } from 'viem'
import { type IndexerChainConfig, indexerChain } from '../config'
import { findBlockAtOrBefore } from '../rpc/blocks'
import type { IndexerRpc } from '../rpc/client'
import { decodeOrNull, encode, multicall } from '../rpc/multicall'
import type { AnchorPrice } from './graph'

const FEED_ABI = parseAbi([
  'function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)',
  'function decimals() view returns (uint8)'
])

/** Same bound as the Chainlink historical source: 2x the longest (daily) heartbeat. */
export const MAX_FEED_AGE_SECONDS = 2 * 86_400

type Round = readonly [bigint, bigint, bigint, bigint, bigint]

/**
 * Reads every configured Chainlink USD feed (and ETH-quoted feed) at the close
 * block in one multicall. Stale or non-positive answers are not anchors.
 * Confidence drops from 1 to 0.8 as the answer ages past one heartbeat.
 */
export async function readAnchors(
  rpc: IndexerRpc,
  chain: IndexerChainConfig,
  block: number,
  closeTimestamp: number,
  mainnet?: IndexerRpc
): Promise<{ anchors: AnchorPrice[]; rejected: Array<{ token: string; reason: string }> }> {
  const usd = Object.entries(chain.usdFeeds)
  const eth = Object.entries(chain.ethFeeds)
  const feeds = [...usd.map(([, feed]) => feed), ...eth.map(([, feed]) => feed.feed)]
  const calls = feeds.flatMap((feed) => [
    { target: feed as Hex, data: encode(FEED_ABI, 'latestRoundData') },
    { target: feed as Hex, data: encode(FEED_ABI, 'decimals') }
  ])
  const results = await multicall(rpc, chain.multicall, calls, block)
  const anchors: AnchorPrice[] = []
  const rejected: Array<{ token: string; reason: string }> = []

  const read = (index: number): { price: number; age: number } | string => {
    const round = decodeOrNull<Round>(FEED_ABI, 'latestRoundData', results[index * 2])
    const decimals = decodeOrNull<number>(FEED_ABI, 'decimals', results[index * 2 + 1])
    if (!round || decimals === null) return 'feed unreadable at block'
    const price = Number(round[1]) / 10 ** Number(decimals)
    const age = closeTimestamp - Number(round[3])
    if (!(price > 0)) return 'non-positive answer'
    if (age > MAX_FEED_AGE_SECONDS) return `stale by ${age}s`
    return { price, age }
  }
  const confidenceFor = (age: number) => (age <= 86_400 ? 1 : 0.8)

  usd.forEach(([token, feed], index) => {
    const value = read(index)
    if (typeof value === 'string') rejected.push({ token, reason: value })
    else
      anchors.push({
        token,
        price: value.price,
        confidence: confidenceFor(value.age),
        source: `chainlink:${feed.toLowerCase()}`
      })
  })
  const ethUsd = anchors.find((anchor) => anchor.token === chain.wrappedNative.toLowerCase())
  eth.forEach(([token, feed], offset) => {
    const value = read(usd.length + offset)
    if (typeof value === 'string' || !ethUsd) {
      rejected.push({ token, reason: typeof value === 'string' ? value : 'no ETH/USD anchor' })
      return
    }
    if (anchors.some((anchor) => anchor.token === token)) return
    anchors.push({
      token,
      price: value.price * ethUsd.price,
      confidence: Math.min(confidenceFor(value.age), ethUsd.confidence),
      source: `chainlink:${feed.feed.toLowerCase()}*eth`
    })
  })
  // Bridged anchors: canonical bridged tokens without a usable native feed take the mainnet Chainlink
  // price at the same close, at lower confidence (a bridge can depeg; see docs/indexer/README.md).
  const missing = (chain.bridged ?? []).filter((entry) => {
    if (anchors.some((anchor) => anchor.token === entry.token.toLowerCase())) return false
    if (entry.until !== undefined && closeTimestamp >= entry.until) {
      rejected.push({ token: entry.token.toLowerCase(), reason: 'bridge failed; no longer an anchor' })
      return false
    }
    return true
  })
  if (missing.length && mainnet && chain.chainId !== 1) {
    const prices = await mainnetCloses(mainnet, closeTimestamp)
    for (const entry of missing) {
      const reference = prices.get(entry.mainnetToken.toLowerCase())
      if (!reference) {
        rejected.push({ token: entry.token.toLowerCase(), reason: 'no mainnet anchor for bridged token' })
        continue
      }
      anchors.push({
        token: entry.token.toLowerCase(),
        price: reference.price,
        confidence: reference.confidence * BRIDGE_FACTOR,
        source: `bridged:${reference.source}`,
        method: 'bridged',
        bridgeFactor: BRIDGE_FACTOR
      })
    }
  }
  return { anchors, rejected }
}

/** Confidence multiplier for a price carried over from mainnet to a bridged token. */
export const BRIDGE_FACTOR = 0.8

const mainnetCache = new Map<number, Promise<Map<string, AnchorPrice>>>()
let mainnetHint: { block: number; timestamp: number } | undefined

/** Mainnet Chainlink anchors at the given close, cached per close timestamp across chains. */
export function mainnetCloses(mainnet: IndexerRpc, closeTimestamp: number): Promise<Map<string, AnchorPrice>> {
  let cached = mainnetCache.get(closeTimestamp)
  if (!cached) {
    cached = (async () => {
      const block = await findBlockAtOrBefore(mainnet, closeTimestamp, mainnetHint)
      mainnetHint = { block, timestamp: await mainnet.blockTimestamp(block) }
      const { anchors } = await readAnchors(mainnet, indexerChain(1), block, closeTimestamp)
      return new Map(anchors.map((anchor) => [anchor.token, anchor]))
    })()
    mainnetCache.set(closeTimestamp, cached)
    cached.catch(() => mainnetCache.delete(closeTimestamp))
  }
  return cached
}
