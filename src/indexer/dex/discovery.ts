import type { Hex } from 'viem'
import type { RawLog } from '../rpc/client'
import { fetchLogsAdaptive } from '../rpc/logs'
import type { DiscoveryContext, PoolRecord } from './types'

/** Factory-event discovery shared by every family whose events carry the pool address. */
export async function discoverFromEvents(
  context: DiscoveryContext,
  topics: Hex[],
  decode: (log: RawLog) => PoolRecord[]
): Promise<void> {
  await fetchLogsAdaptive(
    context.rpc,
    { address: context.source.address, topics: [topics] },
    context.fromBlock,
    context.toBlock,
    { initialSpan: 500_000, maxSpan: 2_000_000, targetLogs: 8_000 },
    async (logs, _from, to) => {
      const pools: PoolRecord[] = []
      for (const log of logs) {
        try {
          pools.push(...decode(log))
        } catch {
          // A log that does not decode under this family's ABI is not a pool.
        }
      }
      await context.persist(pools, to)
    }
  )
}
