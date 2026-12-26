import { encodeEventTopics, type Hex, parseAbi } from 'viem'
import { decodeOrNull, encode } from '../rpc/multicall'
import { discoverFromEvents } from './discovery'
import {
  type DexDecoder,
  decimalsOf,
  eventArgs,
  logBlock,
  logIndex,
  logTimestamp,
  type PoolRecord,
  toUnits
} from './types'

const EVENTS = parseAbi([
  'event PairCreated(address indexed token0, address indexed token1, address pair, uint256 allPairsLength)',
  'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)'
])
const PAIR_ABI = parseAbi([
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)'
])

const PAIR_CREATED = encodeEventTopics({ abi: EVENTS, eventName: 'PairCreated' })[0] as Hex
export const UNISWAP_V2_SWAP = encodeEventTopics({ abi: EVENTS, eventName: 'Swap' })[0] as Hex

/** Constant-product pairs: Uniswap v2 and every fork that keeps its events and `getReserves`. */
export const uniswapV2: DexDecoder = {
  kind: 'uniswap-v2',

  discover(context) {
    return discoverFromEvents(context, [PAIR_CREATED], (log) => {
      const args = eventArgs<{ token0: Hex; token1: Hex; pair: Hex }>(EVENTS, 'PairCreated', log)
      const pair = args.pair.toLowerCase()
      return [
        {
          chainId: context.chain.chainId,
          poolId: pair,
          address: pair,
          source: context.source.id,
          kind: 'uniswap-v2',
          tokens: [args.token0.toLowerCase(), args.token1.toLowerCase()],
          feePpm: 3_000,
          createdBlock: logBlock(log),
          meta: {}
        } satisfies PoolRecord
      ]
    })
  },

  swapTopics: [UNISWAP_V2_SWAP],

  poolIdOf(log) {
    return log.topics[0] === UNISWAP_V2_SWAP ? log.address.toLowerCase() : null
  },

  decodeSwap(log, pool) {
    const args = eventArgs<{ amount0In: bigint; amount1In: bigint; amount0Out: bigint; amount1Out: bigint }>(
      EVENTS,
      'Swap',
      log
    )
    const [token0, token1] = pool.tokens
    // Net flows: a swap can pay in both tokens (flash swaps); price the net direction.
    const net0 = args.amount0In - args.amount0Out
    const net1 = args.amount1In - args.amount1Out
    let trade: { tokenIn: string; tokenOut: string; amountIn: bigint; amountOut: bigint }
    if (net0 > 0n && net1 < 0n) trade = { tokenIn: token0, tokenOut: token1, amountIn: net0, amountOut: -net1 }
    else if (net1 > 0n && net0 < 0n) trade = { tokenIn: token1, tokenOut: token0, amountIn: net1, amountOut: -net0 }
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
    return [{ target: pool.address as Hex, data: encode(PAIR_ABI, 'getReserves') }]
  },

  decodeState(pool, results, tokens) {
    const reserves = decodeOrNull<readonly [bigint, bigint, number]>(PAIR_ABI, 'getReserves', results[0])
    if (!reserves) return null
    const [token0, token1] = pool.tokens
    const d0 = decimalsOf(tokens, token0)
    const d1 = decimalsOf(tokens, token1)
    const spot = []
    if (d0 !== null && d1 !== null && reserves[0] > 0n && reserves[1] > 0n) {
      const r0 = toUnits(reserves[0], d0)
      const r1 = toUnits(reserves[1], d1)
      spot.push({ token: token0, quote: token1, price: r1 / r0 })
    }
    return { balances: [reserves[0], reserves[1]], spot, fingerprint: `${reserves[0]}:${reserves[1]}` }
  }
}
