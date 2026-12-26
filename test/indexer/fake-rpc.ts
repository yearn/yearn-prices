import type { Address, Hex } from 'viem'
import type { IndexerRpc, LogFilter, RawLog } from '../../src/indexer/rpc/client'
import { RpcMetrics } from '../../src/indexer/rpc/metrics'

export interface FakeRpcOptions {
  getLogs?: (filter: LogFilter, from: number, to: number) => RawLog[]
  call?: (to: Address, data: Hex, block: number) => Hex | null
  timestamps?: (block: number) => number
  head?: number
}

export function fakeRpc(options: FakeRpcOptions): IndexerRpc {
  const metrics = new RpcMetrics()
  return {
    chainId: 1,
    metrics,
    async blockNumber() {
      metrics.count('eth_blockNumber')
      return options.head ?? 1_000
    },
    async blockTimestamp(block) {
      metrics.count('eth_getBlockByNumber')
      return options.timestamps ? options.timestamps(block) : block * 12
    },
    async getLogs(filter, from, to) {
      metrics.count('eth_getLogs')
      const logs = options.getLogs ? options.getLogs(filter, from, to) : []
      metrics.logs += logs.length
      return logs
    },
    async call(to, data, block) {
      metrics.count('eth_call')
      return options.call ? options.call(to, data, block) : null
    }
  }
}
