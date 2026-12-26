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
  'function liquidity() view returns (uint128)'
])
export const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
])
export const ERC20_BYTES32_ABI = parseAbi(['function symbol() view returns (bytes32)'])

const POOL_CREATED = encodeEventTopics({ abi: EVENTS, eventName: 'PoolCreated' })[0] as Hex
export const UNISWAP_V3_SWAP = encodeEventTopics({ abi: EVENTS, eventName: 'Swap' })[0] as Hex

const Q96 = 2 ** 96

/** token1 per token0, decimal-adjusted, from sqrtPriceX96. */
export function priceFromSqrtX96(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  const ratio = Number(sqrtPriceX96) / Q96
  return ratio * ratio * 10 ** (decimals0 - decimals1)
}

export const uniswapV3: DexDecoder = {
  kind: 'uniswap-v3',

  discover(context) {
    return discoverFromEvents(context, [POOL_CREATED], (log) => {
      const args = eventArgs<{ token0: Hex; token1: Hex; fee: number; tickSpacing: number; pool: Hex }>(
        EVENTS,
        'PoolCreated',
        log
      )
      const pool = args.pool.toLowerCase()
      return [
        {
          chainId: context.chain.chainId,
          poolId: pool,
          address: pool,
          source: context.source.id,
          kind: 'uniswap-v3',
          tokens: [args.token0.toLowerCase(), args.token1.toLowerCase()],
          feePpm: Number(args.fee),
          createdBlock: logBlock(log),
          meta: { tickSpacing: Number(args.tickSpacing) }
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
      { target: address, data: encode(POOL_ABI, 'slot0') },
      { target: address, data: encode(POOL_ABI, 'liquidity') },
      { target: pool.tokens[0] as Hex, data: encode(ERC20_ABI, 'balanceOf', [address]) },
      { target: pool.tokens[1] as Hex, data: encode(ERC20_ABI, 'balanceOf', [address]) }
    ]
  },

  decodeState(pool, results, tokens) {
    const slot0 = decodeOrNull<readonly [bigint, number]>(POOL_ABI, 'slot0', results[0])
    const liquidity = decodeOrNull<bigint>(POOL_ABI, 'liquidity', results[1])
    if (!slot0 || liquidity === null) return null
    const balance0 = decodeOrNull<bigint>(ERC20_ABI, 'balanceOf', results[2])
    const balance1 = decodeOrNull<bigint>(ERC20_ABI, 'balanceOf', results[3])
    const [token0, token1] = pool.tokens
    const d0 = decimalsOf(tokens, token0)
    const d1 = decimalsOf(tokens, token1)
    const spot = []
    // A pool with no in-range liquidity still reports a price, but nobody can trade at it.
    if (d0 !== null && d1 !== null && slot0[0] > 0n && liquidity > 0n) {
      spot.push({ token: token0, quote: token1, price: priceFromSqrtX96(slot0[0], d0, d1) })
    }
    return {
      balances: [balance0, balance1],
      spot,
      fingerprint: `${slot0[0]}:${liquidity}:${balance0}:${balance1}`
    }
  }
}
