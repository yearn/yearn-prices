import type { IndexerRpc } from './client'

/**
 * Last block whose timestamp is <= `timestamp`. Interpolation search between
 * known bounds; with a hint from the previous day's close it usually settles
 * in 3-5 header reads.
 */
export async function findBlockAtOrBefore(
  rpc: IndexerRpc,
  timestamp: number,
  hint?: { block: number; timestamp: number }
): Promise<number> {
  let high = await rpc.blockNumber()
  let highTs = await rpc.blockTimestamp(high)
  if (highTs <= timestamp) return high
  // A usable hint replaces the genesis bound, which some chains (Optimism before Bedrock) do not serve.
  const useHint = hint !== undefined && hint.timestamp <= timestamp && hint.block > 1
  let low = useHint ? hint.block : 1
  let lowTs = useHint ? hint.timestamp : await rpc.blockTimestamp(low)
  if (lowTs > timestamp) throw new Error(`timestamp ${timestamp} precedes block ${low}`)

  for (let probes = 0; high - low > 1; probes += 1) {
    let guess: number
    if (probes < 12 && highTs > lowTs) {
      guess = low + Math.round(((timestamp - lowTs) / (highTs - lowTs)) * (high - low))
      // Bias the guess inward so interpolation always shrinks the interval.
      guess = Math.min(high - 1, Math.max(low + 1, guess))
    } else {
      guess = Math.floor((low + high) / 2)
    }
    const guessTs = await rpc.blockTimestamp(guess)
    if (guessTs <= timestamp) {
      low = guess
      lowTs = guessTs
      // Probe just past the low bound: post-merge slots make the interpolation land within a block or two.
      if (probes < 12 && high - low > 2) {
        const next = Math.min(high - 1, low + Math.max(1, Math.round((timestamp - lowTs) / 12)) + 1)
        const nextTs = await rpc.blockTimestamp(next)
        if (nextTs <= timestamp) {
          low = next
          lowTs = nextTs
        } else {
          high = next
          highTs = nextTs
        }
      }
    } else {
      high = guess
      highTs = guessTs
    }
  }
  return low
}
