import { encodeEventTopics, type Hex, parseAbi } from 'viem'
import type { DexSource } from '../config'
import { decodeOrNull, encode } from '../rpc/multicall'
import { discoverFromEvents } from './discovery'
import { type DexDecoder, decimalsOf, eventArgs, logBlock, logIndex, logTimestamp, type PoolRecord } from './types'
import { priceFromSqrtX96 } from './uniswap-v3'

const EVENTS = parseAbi([
  'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)',
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)'
])
const STATE_VIEW_ABI = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)'
])

const INITIALIZE = encodeEventTopics({ abi: EVENTS, eventName: 'Initialize' })[0] as Hex
export const UNISWAP_V4_SWAP = encodeEventTopics({ abi: EVENTS, eventName: 'Swap' })[0] as Hex

const NATIVE = '0x0000000000000000000000000000000000000000'
/** Hook permission bits are encoded in the hook address (v4-core Hooks.sol). */
const BEFORE_SWAP_RETURNS_DELTA = 1 << 3
const AFTER_SWAP_RETURNS_DELTA = 1 << 2
/** fee == 0x800000 marks a dynamic-fee pool. */
const DYNAMIC_FEE = 0x800000
/** Depth band: the active liquidity's token amounts within ±10% of the current price. */
const DEPTH_BAND = 1.1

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

/**
 * Raw token amounts the active liquidity holds within ±10% of the price,
 * assuming that liquidity spans the band. A v4 pool has no balance of its own
 * (the PoolManager holds every pool's tokens), so this stands in for depth.
 */
export function bandAmounts(sqrtPriceX96: bigint, liquidity: bigint): [bigint, bigint] {
  if (sqrtPriceX96 === 0n || liquidity === 0n) return [0n, 0n]
  const sqrtP = Number(sqrtPriceX96) / 2 ** 96
  const shrink = 1 - 1 / Math.sqrt(DEPTH_BAND)
  const l = Number(liquidity)
  const amount0 = (l / sqrtP) * shrink
  const amount1 = l * sqrtP * shrink
  const toBig = (value: number) => (Number.isFinite(value) && value > 0 ? BigInt(Math.floor(value)) : 0n)
  return [toBig(amount0), toBig(amount1)]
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
      const [band0, band1] = meta.customCurve ? [0n, 0n] : bandAmounts(slot0[0], liquidity)
      return { balances: [band0, band1], spot, fingerprint: `${slot0[0]}:${liquidity}` }
    }
  }
}
