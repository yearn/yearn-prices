import { encodeEventTopics, type Hex, parseAbi } from 'viem'
import { decodeOrNull, encode } from '../rpc/multicall'
import { discoverFromEvents } from './discovery'
import { type DexDecoder, decimalsOf, eventArgs, logBlock, logIndex, logTimestamp, type PoolRecord } from './types'

const EVENTS = parseAbi([
  'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)',
  'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'
])
const POOL_ABI = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function globalState() view returns (uint160 price, int24 tick)',
  'function liquidity() view returns (uint128)'
])
/** Slipstream (Velodrome/Aerodrome CL) and Algebra creation events; Uniswap's is in EVENTS. */
const OTHER_CREATIONS = parseAbi([
  'event PoolCreated(address indexed token0, address indexed token1, int24 indexed tickSpacing, address pool)',
  'event Pool(address indexed token0, address indexed token1, address pool)'
])
export const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
])
export const ERC20_BYTES32_ABI = parseAbi(['function symbol() view returns (bytes32)'])

const POOL_CREATED = encodeEventTopics({ abi: EVENTS, eventName: 'PoolCreated' })[0] as Hex
const SLIPSTREAM_POOL_CREATED = encodeEventTopics({ abi: [OTHER_CREATIONS[0]] })[0] as Hex
const ALGEBRA_POOL = encodeEventTopics({ abi: [OTHER_CREATIONS[1]] })[0] as Hex

function word(data: Hex, index: number): bigint {
  const start = 2 + index * 64
  return BigInt(`0x${data.slice(start, start + 64)}`)
}

/** A data word as an integer, or null when the payload is too short. */
function firstWord(data: Hex | null, index: number): bigint | null {
  if (!data || data.length < 2 + 64 * (index + 1)) return null
  return word(data, index)
}
export const UNISWAP_V3_SWAP = encodeEventTopics({ abi: EVENTS, eventName: 'Swap' })[0] as Hex

const Q96 = 2 ** 96

/** token1 per token0, decimal-adjusted, from sqrtPriceX96. */
export function priceFromSqrtX96(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  const ratio = Number(sqrtPriceX96) / Q96
  return ratio * ratio * 10 ** (decimals0 - decimals1)
}

export interface V3Meta {
  /** Algebra pools expose `globalState()` instead of `slot0()`. */
  algebra?: boolean
  tickSpacing?: number
}

/**
 * Concentrated-liquidity pools with the Uniswap v3 swap event: Uniswap v3 and
 * forks (Sushi v3, Kodiak v3, Katana Swap, Solidly v3, Ramses-style CL),
 * Slipstream (Velodrome/Aerodrome CL) and Algebra (QuickSwap v3, Camelot v3,
 * Swapr v3). Creation events differ only in which fields are indexed, so token0
 * and token1 come from topics and the pool from the last data word.
 */
export const uniswapV3: DexDecoder = {
  kind: 'uniswap-v3',

  discover(context) {
    const algebra = context.source.v3State === 'globalState'
    return discoverFromEvents(context, [POOL_CREATED, SLIPSTREAM_POOL_CREATED, ALGEBRA_POOL], (log) => {
      if (log.topics.length < 3 || log.data.length < 66) return []
      const token0 = `0x${log.topics[1].slice(26)}`.toLowerCase()
      const token1 = `0x${log.topics[2].slice(26)}`.toLowerCase()
      const pool = `0x${log.data.slice(-40)}`.toLowerCase()
      const fee = log.topics[0] === POOL_CREATED && log.topics[3] ? Number(BigInt(log.topics[3])) : null
      const meta: V3Meta = algebra ? { algebra: true } : {}
      return [
        {
          chainId: context.chain.chainId,
          poolId: pool,
          address: pool,
          source: context.source.id,
          kind: 'uniswap-v3',
          tokens: [token0, token1],
          feePpm: fee !== null && fee < 1_000_000 ? fee : null,
          createdBlock: logBlock(log),
          meta: meta as Record<string, unknown>
        } satisfies PoolRecord
      ]
    })
  },

  swapTopics: [UNISWAP_V3_SWAP],

  poolIdOf(log) {
    return log.topics[0] === UNISWAP_V3_SWAP ? log.address.toLowerCase() : null
  },

  decodeSwap(log, pool) {
    const args = eventArgs<{ amount0: bigint; amount1: bigint }>(EVENTS, 'Swap', log)
    const [token0, token1] = pool.tokens
    // Positive amounts flow into the pool.
    let trade: { tokenIn: string; tokenOut: string; amountIn: bigint; amountOut: bigint }
    if (args.amount0 > 0n && args.amount1 < 0n)
      trade = { tokenIn: token0, tokenOut: token1, amountIn: args.amount0, amountOut: -args.amount1 }
    else if (args.amount1 > 0n && args.amount0 < 0n)
      trade = { tokenIn: token1, tokenOut: token0, amountIn: args.amount1, amountOut: -args.amount0 }
    else return null
    return {
      poolId: pool.poolId,
      ...trade,
      block: logBlock(log),
      timestamp: logTimestamp(log) ?? 0,
      logIndex: logIndex(log)
    }
  },

  stateCalls(pool) {
    const address = pool.address as Hex
    return [
      { target: address, data: encode(POOL_ABI, (pool.meta as V3Meta).algebra ? 'globalState' : 'slot0') },
      { target: address, data: encode(POOL_ABI, 'liquidity') },
      { target: pool.tokens[0] as Hex, data: encode(ERC20_ABI, 'balanceOf', [address]) },
      { target: pool.tokens[1] as Hex, data: encode(ERC20_ABI, 'balanceOf', [address]) }
    ]
  },

  decodeState(pool, results, tokens) {
    // sqrtPrice is the first word of slot0 (Uniswap: 7 fields, Slipstream: 6) and of Algebra's globalState.
    const sqrtPrice = firstWord(results[0], 0)
    const liquidity = decodeOrNull<bigint>(POOL_ABI, 'liquidity', results[1])
    if (sqrtPrice === null || liquidity === null) return null
    const balance0 = decodeOrNull<bigint>(ERC20_ABI, 'balanceOf', results[2])
    const balance1 = decodeOrNull<bigint>(ERC20_ABI, 'balanceOf', results[3])
    const [token0, token1] = pool.tokens
    const d0 = decimalsOf(tokens, token0)
    const d1 = decimalsOf(tokens, token1)
    const spot = []
    // A pool with no in-range liquidity still reports a price, but nobody can trade at it.
    if (d0 !== null && d1 !== null && sqrtPrice > 0n && liquidity > 0n) {
      spot.push({ token: token0, quote: token1, price: priceFromSqrtX96(sqrtPrice, d0, d1) })
    }
    return {
      balances: [balance0, balance1],
      spot,
      fingerprint: `${sqrtPrice}:${liquidity}:${balance0}:${balance1}`
    }
  }
}
