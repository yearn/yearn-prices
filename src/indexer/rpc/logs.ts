import { type IndexerRpc, isTransientRpcError, type LogFilter, logBackoff, type RawLog, sleep } from './client'

export interface AdaptiveLogOptions {
  /** First block span to request. */
  initialSpan: number
  maxSpan: number
  /** Grow the span while responses stay under this many logs. */
  targetLogs?: number
  /** Attempts for a single-block range before giving up. */
  maxSingleBlockAttempts?: number
}

/**
 * Fetches logs over [fromBlock, toBlock] with plain eth_getLogs, halving the
 * span on "too many results", response-size and timeout errors and growing it
 * again while responses stay small. Rate limits and endpoint cooldowns wait
 * and retry the same range instead of splitting it.
 *
 * `onChunk` receives ranges in ascending, gap-free order, so a caller can
 * checkpoint `chunkTo` after persisting each chunk.
 */
export async function fetchLogsAdaptive(
  rpc: IndexerRpc,
  filter: LogFilter,
  fromBlock: number,
  toBlock: number,
  options: AdaptiveLogOptions,
  onChunk: (logs: RawLog[], chunkFrom: number, chunkTo: number) => Promise<void> | void
): Promise<number> {
  const targetLogs = options.targetLogs ?? 5_000
  const maxSingleBlockAttempts = options.maxSingleBlockAttempts ?? 4
  let span = Math.max(1, Math.min(options.initialSpan, options.maxSpan))
  let cursor = fromBlock
  let singleBlockFailures = 0
  let transientDelay = 2_000
  let lastSpan = span

  while (cursor <= toBlock) {
    const end = Math.min(toBlock, cursor + span - 1)
    let logs: RawLog[]
    try {
      logs = await rpc.getLogs(filter, cursor, end)
    } catch (error) {
      if (isTransientRpcError(error)) {
        rpc.metrics.retries += 1
        if (transientDelay > 600_000) throw error
        logBackoff(`eth_getLogs [${cursor}, ${end}]`, transientDelay, error)
        await sleep(transientDelay)
        transientDelay *= 2
        continue
      }
      if (span > 1) {
        rpc.metrics.splits += 1
        span = Math.max(1, Math.floor(span / 2))
        continue
      }
      singleBlockFailures += 1
      if (singleBlockFailures >= maxSingleBlockAttempts) throw error
      await sleep(1_000 * singleBlockFailures)
      continue
    }
    transientDelay = 2_000
    singleBlockFailures = 0
    await onChunk(logs, cursor, end)
    cursor = end + 1
    lastSpan = span
    if (logs.length < targetLogs / 2) span = Math.min(options.maxSpan, span * 2)
    else if (logs.length > targetLogs) span = Math.max(1, Math.floor(span * 0.75))
  }
  return lastSpan
}
