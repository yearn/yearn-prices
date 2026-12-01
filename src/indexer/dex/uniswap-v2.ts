import { encodeEventTopics, type Hex, parseAbi } from 'viem'
import { decodeOrNull, encode } from '../rpc/multicall'
import { probeAmount } from './curve'
import { discoverFromEvents } from './discovery'
import {
  type DexDecoder,
  decimalsOf,
  eventArgs,
  logBlock,
  logIndex,
  logTimestamp,
  type PoolRecord,
  type SpotQuote,
  toUnits
} from './types'

const EVENTS = parseAbi([
  'event PairCreated(address indexed token0, address indexed token1, address pair, uint256 allPairsLength)',
  'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)'
])
/** Solidly-family creation and swap events (Velodrome/Aerodrome v2, Equalizer and other Solidly forks). */
const SOLIDLY_EVENTS = parseAbi([
  'event PairCreated(address indexed token0, address indexed token1, bool stable, address pair, uint256 allPairsLength)',
  'event PoolCreated(address indexed token0, address indexed token1, bool indexed stable, address pool, uint256 allPoolsLength)',
  'event Swap(address indexed sender, address indexed to, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out)'
])
const PAIR_ABI = parseAbi([
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function getAmountOut(uint256 amountIn, address tokenIn) view returns (uint256)'
])

const PAIR_CREATED = encodeEventTopics({ abi: EVENTS, eventName: 'PairCreated' })[0] as Hex
const SOLIDLY_PAIR_CREATED = encodeEventTopics({ abi: [SOLIDLY_EVENTS[0]] })[0] as Hex
const SOLIDLY_POOL_CREATED = encodeEventTopics({ abi: [SOLIDLY_EVENTS[1]] })[0] as Hex
export const UNISWAP_V2_SWAP = encodeEventTopics({ abi: EVENTS, eventName: 'Swap' })[0] as Hex
export const SOLIDLY_SWAP = encodeEventTopics({ abi: [SOLIDLY_EVENTS[2]] })[0] as Hex

export interface V2Meta {
  /** Solidly/Camelot stable (x^3y + y^3x) pair: the reserve ratio is not the price. */
  stable?: boolean
}

function word(data: Hex, index: number): bigint {
  const start = 2 + index * 64
  return BigInt(`0x${data.slice(start, start + 64)}`)
}

/**
 * Constant-product and Solidly-style pairs: Uniswap v2 and its forks
 * (SushiSwap, QuickSwap, SpookySwap, Camelot v2, Kodiak v2, …) and Solidly
 * forks (Velodrome/Aerodrome v2, Equalizer). Both swap events carry the same
 * four amounts in data. Stable pairs are priced from `getAmountOut` both ways.
 */
export const uniswapV2: DexDecoder = {
  kind: 'uniswap-v2',

  discover(context) {
    return discoverFromEvents(context, [PAIR_CREATED, SOLIDLY_PAIR_CREATED, SOLIDLY_POOL_CREATED], (log) => {
      let token0: Hex
      let token1: Hex
      let pair: Hex
      let stable = false
      if (log.topics[0] === PAIR_CREATED) {
        const args = eventArgs<{ token0: Hex; token1: Hex; pair: Hex }>(EVENTS, 'PairCreated', log)
        ;({ token0, token1, pair } = args)
      } else if (log.topics[0] === SOLIDLY_PAIR_CREATED) {
        const args = eventArgs<{ token0: Hex; token1: Hex; pair: Hex; stable: boolean }>(
          [SOLIDLY_EVENTS[0]],
          'PairCreated',
          log
        )
        ;({ token0, token1, pair, stable } = args)
      } else {
        const args = eventArgs<{ token0: Hex; token1: Hex; pool: Hex; stable: boolean }>(
          [SOLIDLY_EVENTS[1]],
          'PoolCreated',
          log
        )
        ;({ token0, token1, stable } = args)
        pair = args.pool
      }
      const address = pair.toLowerCase()
      return [
        {
          chainId: context.chain.chainId,
          poolId: address,
          address,
          source: context.source.id,
          kind: 'uniswap-v2',
          tokens: [token0.toLowerCase(), token1.toLowerCase()],
          feePpm: log.topics[0] === PAIR_CREATED ? 3_000 : null,
          createdBlock: logBlock(log),
          meta: stable ? { stable: true } : {}
        } satisfies PoolRecord
      ]
    })
  },

  swapTopics: [UNISWAP_V2_SWAP, SOLIDLY_SWAP],

  poolIdOf(log) {
    return log.topics[0] === UNISWAP_V2_SWAP || log.topics[0] === SOLIDLY_SWAP ? log.address.toLowerCase() : null
  },

  decodeSwap(log, pool) {
    if (log.data.length < 2 + 64 * 4) return null
    const [token0, token1] = pool.tokens
    // Net flows: a swap can pay in both tokens (flash swaps); price the net direction.
    const net0 = word(log.data, 0) - word(log.data, 2)
    const net1 = word(log.data, 1) - word(log.data, 3)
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
    // Read the first two words only: Camelot returns four values, Solidly forks three.
    const raw = results[0]
    if (!raw || raw.length < 2 + 64 * 2) return null
    const reserve0 = word(raw, 0)
    const reserve1 = word(raw, 1)
    const [token0, token1] = pool.tokens
    const d0 = decimalsOf(tokens, token0)
    const d1 = decimalsOf(tokens, token1)
    const spot: SpotQuote[] = []
    if (!(pool.meta as V2Meta).stable && d0 !== null && d1 !== null && reserve0 > 0n && reserve1 > 0n) {
      spot.push({ token: token0, quote: token1, price: toUnits(reserve1, d1) / toUnits(reserve0, d0) })
    }
    return { balances: [reserve0, reserve1], spot, fingerprint: `${reserve0}:${reserve1}` }
  },

  quoteCalls(pool, state) {
    if (!(pool.meta as V2Meta).stable) return []
    const target = pool.address as Hex
    return [
      { target, data: encode(PAIR_ABI, 'getAmountOut', [probeAmount(state.balances[0]), pool.tokens[0]]) },
      { target, data: encode(PAIR_ABI, 'getAmountOut', [probeAmount(state.balances[1]), pool.tokens[1]]) }
    ]
  },

  decodeQuotes(pool, state, results, tokens) {
    if (!(pool.meta as V2Meta).stable) return []
    const forward = decodeOrNull<bigint>(PAIR_ABI, 'getAmountOut', results[0])
    const backward = decodeOrNull<bigint>(PAIR_ABI, 'getAmountOut', results[1])
    const [token0, token1] = pool.tokens
    const d0 = decimalsOf(tokens, token0)
    const d1 = decimalsOf(tokens, token1)
    const dx0 = probeAmount(state.balances[0])
    const dx1 = probeAmount(state.balances[1])
    if (!forward || !backward || d0 === null || d1 === null || dx0 === 0n || dx1 === 0n) return []
    // Geometric mean of both directions cancels the fee.
    const oneToZero = toUnits(forward, d1) / toUnits(dx0, d0)
    const zeroToOne = toUnits(backward, d0) / toUnits(dx1, d1)
    return [{ token: token0, quote: token1, price: Math.sqrt(oneToZero / zeroToOne) }]
  }
}
