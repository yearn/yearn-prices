import { encodeEventTopics, type Hex, parseAbi } from 'viem'
import type { DexSource } from '../config'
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
  type PoolState
} from './types'
import { priceFromSqrtX96 } from './uniswap-v3'

const EVENTS = parseAbi([
  'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)',
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)'
])
const STATE_VIEW_ABI = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)',
  'function getTickBitmap(bytes32 poolId, int16 tick) view returns (uint256 tickBitmap)',
  'function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)'
])
/** At most this many initialized ticks per pool are read for the depth walk (nearest to the price first). */
const MAX_BAND_TICKS = 48

const INITIALIZE = encodeEventTopics({ abi: EVENTS, eventName: 'Initialize' })[0] as Hex
export const UNISWAP_V4_SWAP = encodeEventTopics({ abi: EVENTS, eventName: 'Swap' })[0] as Hex

const NATIVE = '0x0000000000000000000000000000000000000000'
/** Hook permission bits are encoded in the hook address (v4-core Hooks.sol). */
const BEFORE_SWAP_RETURNS_DELTA = 1 << 3
const AFTER_SWAP_RETURNS_DELTA = 1 << 2
/** fee == 0x800000 marks a dynamic-fee pool. */
const DYNAMIC_FEE = 0x800000
/** Depth band: ±1% of price is ±100 ticks (1.0001^100 ≈ 1.01). */
const BAND_TICKS = 100

export interface UniswapV4Meta {
  hooks: string
  /** The hook can rewrite swap deltas (custom curve); the pool's own price and events are not trade evidence. */
  customCurve: boolean
  dynamicFee: boolean
  tickSpacing: number
  /** Which pool currencies were native ETH (stored as the wrapped native token). */
  native: number[]
}

export function hookFlags(hooks: string): { customCurve: boolean } {
  const low = Number.parseInt(hooks.slice(-4), 16)
  return { customCurve: (low & (BEFORE_SWAP_RETURNS_DELTA | AFTER_SWAP_RETURNS_DELTA)) !== 0 }
}

/** Bitmap words (int16 positions) covering the band around `tick`, in compressed ticks. */
export function bandWords(tick: number, tickSpacing: number): number[] {
  const compressed = (value: number) => Math.floor(value / tickSpacing)
  const first = compressed(tick - BAND_TICKS) >> 8
  const last = compressed(tick + BAND_TICKS) >> 8
  const words: number[] = []
  for (let word = first; word <= last; word += 1) words.push(word)
  return words
}

/** Initialized ticks within ±BAND_TICKS of `tick`, nearest first, from bitmap words. */
export function initializedTicks(tick: number, tickSpacing: number, words: Map<number, bigint>): number[] {
  const ticks: number[] = []
  for (const [word, bitmap] of words) {
    if (bitmap === 0n) continue
    for (let bit = 0; bit < 256; bit += 1) {
      if (((bitmap >> BigInt(bit)) & 1n) === 0n) continue
      const boundary = (word * 256 + bit) * tickSpacing
      if (Math.abs(boundary - tick) <= BAND_TICKS) ticks.push(boundary)
    }
  }
  return ticks.sort((a, b) => Math.abs(a - tick) - Math.abs(b - tick)).slice(0, MAX_BAND_TICKS)
}

/**
 * Raw token amounts within ±BAND_TICKS of the price, walking the liquidity
 * across initialized ticks: crossing a tick upward adds its liquidityNet,
 * crossing downward subtracts it. token0 is the liquidity above the price,
 * token1 below. Exact for the initialized ticks read; ticks beyond the read
 * limit are treated as the band edge.
 */
export function walkDepth(
  sqrtPriceX96: bigint,
  tick: number,
  liquidity: bigint,
  netByTick: Map<number, bigint>
): [bigint, bigint] {
  if (sqrtPriceX96 === 0n) return [0n, 0n]
  const sqrtAt = (t: number) => 1.0001 ** (t / 2)
  const sqrtP = Number(sqrtPriceX96) / 2 ** 96
  const sorted = [...netByTick.keys()].sort((a, b) => a - b)
  let amount0 = 0
  let l = Number(liquidity)
  let from = sqrtP
  for (const t of [...sorted.filter((value) => value > tick), tick + BAND_TICKS]) {
    if (t > tick + BAND_TICKS) break
    const to = sqrtAt(t)
    if (l > 0 && to > from) amount0 += l * (1 / from - 1 / to)
    from = to
    l += Number(netByTick.get(t) ?? 0n)
  }
  let amount1 = 0
  l = Number(liquidity)
  from = sqrtP
  for (const t of [...sorted.filter((value) => value <= tick).reverse(), tick - BAND_TICKS]) {
    if (t < tick - BAND_TICKS) break
    const to = sqrtAt(t)
    if (l > 0 && from > to) amount1 += l * (from - to)
    from = to
    l -= Number(netByTick.get(t) ?? 0n)
  }
  const toBig = (value: number) => (Number.isFinite(value) && value > 0 ? BigInt(Math.floor(value)) : 0n)
  return [toBig(amount0), toBig(amount1)]
}

/** Writes the walked depth into the phase-1 state's balances (shared object). */
function applyDepth(state: PoolState, net: Map<number, bigint>): void {
  if (state.tick === undefined || !state.liquidity) return
  const [amount0, amount1] = walkDepth(BigInt(state.fingerprint.split(':')[0]), state.tick, state.liquidity, net)
  state.balances[0] = amount0
  state.balances[1] = amount1
}

/** Uniswap v4: one PoolManager per chain; pools are keyed by their 32-byte id. */
export function uniswapV4Decoder(source: Pick<DexSource, 'address' | 'stateView'>, wrappedNative: string): DexDecoder {
  const manager = source.address.toLowerCase()
  const stateView = source.stateView as Hex
  const wrapped = wrappedNative.toLowerCase()
  return {
    kind: 'uniswap-v4',

    discover(context) {
      return discoverFromEvents(context, [INITIALIZE], (log) => {
        const args = eventArgs<{
          id: Hex
          currency0: Hex
          currency1: Hex
          fee: number
          tickSpacing: number
          hooks: Hex
        }>(EVENTS, 'Initialize', log)
        const currencies = [args.currency0.toLowerCase(), args.currency1.toLowerCase()]
        const native = currencies.flatMap((currency, index) => (currency === NATIVE ? [index] : []))
        const tokens = currencies.map((currency) => (currency === NATIVE ? wrapped : currency))
        const fee = Number(args.fee)
        const meta: UniswapV4Meta = {
          hooks: args.hooks.toLowerCase(),
          customCurve: hookFlags(args.hooks).customCurve,
          dynamicFee: fee === DYNAMIC_FEE,
          tickSpacing: Number(args.tickSpacing),
          native
        }
        return [
          {
            chainId: context.chain.chainId,
            poolId: args.id.toLowerCase(),
            address: args.id.toLowerCase(),
            source: context.source.id,
            kind: 'uniswap-v4',
            // An ETH/WETH pool collapses to one token and is never priced.
            tokens: [...new Set(tokens)],
            feePpm: fee === DYNAMIC_FEE ? null : fee,
            createdBlock: logBlock(log),
            meta: meta as unknown as Record<string, unknown>
          } satisfies PoolRecord
        ]
      })
    },

    swapTopics: [UNISWAP_V4_SWAP],

    poolIdOf(log) {
      if (log.topics[0] !== UNISWAP_V4_SWAP || log.address.toLowerCase() !== manager) return null
      return (log.topics[1] ?? '').toLowerCase()
    },

    decodeSwap(log, pool) {
      const meta = pool.meta as unknown as UniswapV4Meta
      if (meta.customCurve || pool.tokens.length < 2) return null
      const args = eventArgs<{ amount0: bigint; amount1: bigint }>(EVENTS, 'Swap', log)
      const [token0, token1] = pool.tokens
      // v4 reports the swapper's balance delta: negative is paid into the pool.
      let trade: { tokenIn: string; tokenOut: string; amountIn: bigint; amountOut: bigint }
      if (args.amount0 < 0n && args.amount1 > 0n)
        trade = { tokenIn: token0, tokenOut: token1, amountIn: -args.amount0, amountOut: args.amount1 }
      else if (args.amount1 < 0n && args.amount0 > 0n)
        trade = { tokenIn: token1, tokenOut: token0, amountIn: -args.amount1, amountOut: args.amount0 }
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
      return [
        { target: stateView, data: encode(STATE_VIEW_ABI, 'getSlot0', [pool.poolId]) },
        { target: stateView, data: encode(STATE_VIEW_ABI, 'getLiquidity', [pool.poolId]) }
      ]
    },

    decodeState(pool, results, tokens) {
      const slot0 = decodeOrNull<readonly [bigint, number, number, number]>(STATE_VIEW_ABI, 'getSlot0', results[0])
      const liquidity = decodeOrNull<bigint>(STATE_VIEW_ABI, 'getLiquidity', results[1])
      if (!slot0 || liquidity === null || pool.tokens.length < 2) return null
      const meta = pool.meta as unknown as UniswapV4Meta
      const [token0, token1] = pool.tokens
      const d0 = decimalsOf(tokens, token0)
      const d1 = decimalsOf(tokens, token1)
      const spot = []
      if (!meta.customCurve && d0 !== null && d1 !== null && slot0[0] > 0n && liquidity > 0n) {
        spot.push({ token: token0, quote: token1, price: priceFromSqrtX96(slot0[0], d0, d1) })
      }
      // Depth is filled in by phase 2 from the tick bitmap; until then the pool counts as shallow.
      return {
        balances: [0n, 0n],
        spot,
        fingerprint: `${slot0[0]}:${liquidity}`,
        tick: Number(slot0[1]),
        liquidity: meta.customCurve ? 0n : liquidity
      }
    },

    quoteCalls(pool, state) {
      const meta = pool.meta as unknown as UniswapV4Meta
      if (state.tick === undefined || !state.liquidity) return []
      return bandWords(state.tick, meta.tickSpacing || 1).map((word) => ({
        target: stateView,
        data: encode(STATE_VIEW_ABI, 'getTickBitmap', [pool.poolId, word])
      }))
    },

    decodeQuotes(pool, state, results) {
      const meta = pool.meta as unknown as UniswapV4Meta
      if (state.tick === undefined || !state.liquidity) return []
      const spacing = meta.tickSpacing || 1
      const words = new Map<number, bigint>()
      bandWords(state.tick, spacing).forEach((word, index) => {
        words.set(word, decodeOrNull<bigint>(STATE_VIEW_ABI, 'getTickBitmap', results[index]) ?? 0n)
      })
      state.bandTicks = initializedTicks(state.tick, spacing, words)
      // Without initialized ticks in the band, the active liquidity spans the whole band.
      if (state.bandTicks.length === 0) applyDepth(state, new Map())
      return []
    },

    depthCalls(pool, state) {
      return (state.bandTicks ?? []).map((tick) => ({
        target: stateView,
        data: encode(STATE_VIEW_ABI, 'getTickLiquidity', [pool.poolId, tick])
      }))
    },

    decodeDepth(_pool, state, results) {
      const net = new Map<number, bigint>()
      ;(state.bandTicks ?? []).forEach((tick, index) => {
        const info = decodeOrNull<readonly [bigint, bigint]>(STATE_VIEW_ABI, 'getTickLiquidity', results[index])
        if (info) net.set(tick, info[1])
      })
      applyDepth(state, net)
    }
  }
}
