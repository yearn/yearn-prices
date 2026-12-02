import { decodeEventLog, type Hex } from 'viem'
import type { DexKind, DexSource, IndexerChainConfig } from '../config'
import type { IndexerRpc, RawLog } from '../rpc/client'
import type { Call } from '../rpc/multicall'

export interface PoolRecord {
  /** Database id, when loaded from the store. */
  id?: number
  chainId: number
  /** Lowercase pool address, or the Balancer v2 pool id. */
  poolId: string
  address: string
  source: string
  kind: DexKind
  /** Lowercase token addresses in pool order (native ETH mapped to the wrapped token). */
  tokens: string[]
  feePpm: number | null
  createdBlock: number | null
  meta: Record<string, unknown>
  /** Epoch day the pool first held the liquidity floor (null: never, or not loaded). */
  trackedFromDay?: number | null
}

export interface TokenInfo {
  address: string
  decimals: number | null
  symbol: string | null
}

/** One executed swap leg, raw token units. */
export interface Trade {
  poolId: string
  tokenIn: string
  tokenOut: string
  amountIn: bigint
  amountOut: bigint
  block: number
  timestamp: number
  logIndex: number
}

/** A close-block spot quote: `price` quote units per 1 `token`, decimal-adjusted. */
export interface SpotQuote {
  token: string
  quote: string
  price: number
}

export interface PoolState {
  /** Raw balances in pool token order (null when unreadable). */
  balances: Array<bigint | null>
  spot: SpotQuote[]
  /** Stable fingerprint of the raw state, used for staleness. */
  fingerprint: string
  /** Pool fee as a fraction, when the pool reports it (Curve). */
  fee?: number | null
  /** Concentrated liquidity: current tick and active liquidity, for phase-2 depth reads. */
  tick?: number
  liquidity?: bigint
  /** Initialized ticks within the depth band, found in phase 2. */
  bandTicks?: number[]
}

export interface DiscoveryContext {
  rpc: IndexerRpc
  chain: IndexerChainConfig
  source: DexSource
  fromBlock: number
  toBlock: number
  /** Persist pools found so far and advance the checkpoint to `throughBlock`. */
  persist(pools: PoolRecord[], throughBlock: number): Promise<void>
}

/**
 * Everything specific to one DEX family. Adding a DEX family means one
 * implementation of this interface plus a `DexSource` entry per deployment.
 */
export interface DexDecoder {
  kind: DexKind
  discover(context: DiscoveryContext): Promise<void>
  /** topic0 values of the swap events this family emits. */
  swapTopics: Hex[]
  /** Maps a swap log to the pool id it belongs to (null when the log is not this family's). */
  poolIdOf(log: RawLog): string | null
  decodeSwap(log: RawLog, pool: PoolRecord): Trade | null
  /** Phase 1 state reads at the close block. */
  stateCalls(pool: PoolRecord): Call[]
  decodeState(pool: PoolRecord, results: Array<Hex | null>, tokens: Map<string, TokenInfo>): PoolState | null
  /** Optional phase 2 reads that need phase 1 balances (Curve get_dy). */
  quoteCalls?(pool: PoolRecord, state: PoolState): Call[]
  /** Optional phase 3 reads that need phase 2 results (Uniswap v4 tick liquidity); they update the state in place. */
  depthCalls?(pool: PoolRecord, state: PoolState): Call[]
  decodeDepth?(pool: PoolRecord, state: PoolState, results: Array<Hex | null>): void
  decodeQuotes?(
    pool: PoolRecord,
    state: PoolState,
    results: Array<Hex | null>,
    tokens: Map<string, TokenInfo>
  ): SpotQuote[]
}

export function logBlock(log: RawLog): number {
  return Number.parseInt(log.blockNumber, 16)
}

export function logIndex(log: RawLog): number {
  return Number.parseInt(log.logIndex, 16)
}

export function logTimestamp(log: RawLog): number | null {
  return log.blockTimestamp ? Number.parseInt(log.blockTimestamp, 16) : null
}

export function decimalsOf(tokens: Map<string, TokenInfo>, token: string): number | null {
  return tokens.get(token)?.decimals ?? null
}

/** Raw integer amount to a float in token units. */
export function toUnits(amount: bigint, decimals: number): number {
  if (decimals <= 0) return Number(amount)
  const scale = 10n ** BigInt(decimals)
  const whole = amount / scale
  const fraction = amount % scale
  return Number(whole) + Number(fraction) / Number(scale)
}

/** Decodes a log's arguments by event name; throws when the log does not match. */
export function eventArgs<T>(abi: readonly unknown[], eventName: string, log: RawLog): T {
  // biome-ignore lint/suspicious/noExplicitAny: event names are dynamic here; callers state the argument shape.
  const decoded = decodeEventLog({ abi: abi as any, eventName, data: log.data, topics: log.topics as [Hex, ...Hex[]] })
  return decoded.args as T
}
