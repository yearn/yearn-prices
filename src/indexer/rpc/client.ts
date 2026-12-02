import type { Address, Hex, PublicClient } from 'viem'
import { getChainClient } from '../../clients/rpc'
import { RpcMetrics } from './metrics'

/** A raw log as returned by `eth_getLogs` (hex quantities; `blockTimestamp` when the node provides it). */
export interface RawLog {
  address: Address
  topics: Hex[]
  data: Hex
  blockNumber: Hex
  logIndex: Hex
  transactionHash: Hex
  blockTimestamp?: Hex
}

export interface LogFilter {
  address?: Address | Address[]
  topics: Array<Hex | Hex[] | null>
}

/**
 * The few RPC methods the indexer needs. Everything goes through here so the
 * run can report exact call counts, and tests can supply a fake.
 */
export interface IndexerRpc {
  readonly chainId: number
  readonly metrics: RpcMetrics
  blockNumber(): Promise<number>
  blockTimestamp(block: number): Promise<number>
  getLogs(filter: LogFilter, fromBlock: number, toBlock: number): Promise<RawLog[]>
  /**
   * Returns null when the call reverts or returns no data. Transport failures throw.
   * A null `to` runs `data` as creation code (deployless calls).
   */
  call(to: Address | null, data: Hex, block: number): Promise<Hex | null>
}

const MAX_TRANSIENT_ATTEMPTS = 8
const MAX_BACKOFF_MS = 60_000

function messageOf(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; current && depth < 6; depth += 1) {
    const value = current as { name?: unknown; message?: unknown; details?: unknown; cause?: unknown }
    parts.push(String(value.name ?? ''), String(value.message ?? ''), String(value.details ?? ''))
    current = value.cause
  }
  return parts.join(' ')
}

/**
 * Rate limits, endpoint cooldowns, gateway failures and empty (null) JSON-RPC
 * bodies, which viem reports as "Cannot destructure property 'error'": wait
 * and retry the same request.
 */
export function isTransientRpcError(error: unknown): boolean {
  return /too many requests|rate.?limit|cooling down|quota|\b429\b|\b502\b|\b503\b|\b504\b|ECONNRESET|socket|fetch failed|Cannot destructure property 'error'/i.test(
    messageOf(error)
  )
}

/**
 * Request timeouts. Retried for single-answer requests (block headers, calls);
 * eth_getLogs instead splits the range, since a big range is the usual cause.
 */
export function isTimeoutError(error: unknown): boolean {
  return /took too long|timed out|TimeoutError|ETIMEDOUT/i.test(messageOf(error))
}

/** Execution reverts are answers, not failures. */
export function isRevert(error: unknown): boolean {
  return /revert|execution reverted|invalid opcode|out of gas|returned no data|ContractFunctionExecutionError|CallExecutionError/i.test(
    messageOf(error)
  )
}

/** One line per backoff, so a long provider cooldown is visible. URLs are redacted: they carry API keys. */
export function logBackoff(what: string, delayMs: number, error: unknown): void {
  const reason = messageOf(error)
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
  console.warn(`rpc: ${what}; waiting ${Math.round(delayMs / 1000)}s (${reason})`)
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Retries transient errors with capped exponential backoff. The shared viem
 * transport already quarantines an endpoint for its Retry-After (capped at the
 * one-hour ceiling) and fails fast while cooling, so waiting here is what turns
 * that cooldown into a pause instead of a failed run.
 */
export async function withTransientRetry<T>(metrics: RpcMetrics, run: () => Promise<T>): Promise<T> {
  let delay = 2_000
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      if (!(isTransientRpcError(error) || isTimeoutError(error)) || attempt >= MAX_TRANSIENT_ATTEMPTS) throw error
      metrics.retries += 1
      logBackoff('transient error', delay, error)
      await sleep(delay)
      delay = Math.min(MAX_BACKOFF_MS, delay * 2)
    }
  }
}

const hex = (value: number) => `0x${value.toString(16)}` as Hex

/**
 * The indexer's own RPC: INDEXER_RPC_URL_<chainId> when set (a key separate
 * from the live Worker's, so a backfill can never throttle or exhaust it),
 * otherwise the shared RPC_URL_<chainId>.
 */
export function indexerRpcSource(chainId: number, env: Record<string, string | undefined> = process.env) {
  const dedicated = env[`INDEXER_RPC_URL_${chainId}`]
  return dedicated ? { shared: false, env: { [`RPC_URL_${chainId}`]: dedicated } } : { shared: true, env }
}

export function createIndexerRpc(chainId: number, client?: PublicClient | null): IndexerRpc {
  const viem = client ?? getChainClient(chainId, indexerRpcSource(chainId).env)
  if (!viem) throw new Error(`INDEXER_RPC_URL_${chainId} / RPC_URL_${chainId} is not configured`)
  const metrics = new RpcMetrics()
  const timestamps = new Map<number, number>()

  return {
    chainId,
    metrics,
    async blockNumber() {
      metrics.count('eth_blockNumber')
      return Number(await withTransientRetry(metrics, () => viem.getBlockNumber({ cacheTime: 0 })))
    },
    async blockTimestamp(block) {
      const cached = timestamps.get(block)
      if (cached !== undefined) return cached
      metrics.count('eth_getBlockByNumber')
      const result = await withTransientRetry(metrics, () => viem.getBlock({ blockNumber: BigInt(block) }))
      const timestamp = Number(result.timestamp)
      timestamps.set(block, timestamp)
      return timestamp
    },
    async getLogs(filter, fromBlock, toBlock) {
      metrics.count('eth_getLogs')
      const logs = (await viem.request({
        method: 'eth_getLogs',
        params: [{ ...filter, fromBlock: hex(fromBlock), toBlock: hex(toBlock) }]
        // biome-ignore lint/suspicious/noExplicitAny: raw request keeps provider-specific fields (blockTimestamp).
      } as any)) as RawLog[]
      metrics.logs += logs.length
      return logs
    },
    async call(to, data, block) {
      metrics.count('eth_call')
      return withTransientRetry(metrics, async () => {
        try {
          const result = await viem.call({ ...(to ? { to } : {}), data, blockNumber: BigInt(block) })
          return result.data && result.data !== '0x' ? result.data : null
        } catch (error) {
          if (!isTransientRpcError(error) && isRevert(error)) return null
          throw error
        }
      })
    }
  }
}
