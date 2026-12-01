import { type Hex, parseAbi } from 'viem'
import type { IndexerChainConfig } from '../config'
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
  closeTimestamp: number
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
  return { anchors, rejected }
}
