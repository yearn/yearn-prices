import { encodeAbiParameters, encodeEventTopics, type Hex, parseAbi } from 'viem'
import { describe, expect, it } from 'vitest'
import { balancerDecoder, balancerPoolAddress, weightedSpot } from '../../src/indexer/dex/balancer-v2'
import { CURVE_SWAP_TOPICS, curve, linkMetapools } from '../../src/indexer/dex/curve'
import type { PoolRecord, TokenInfo } from '../../src/indexer/dex/types'
import { uniswapV2 } from '../../src/indexer/dex/uniswap-v2'
import { priceFromSqrtX96, uniswapV3 } from '../../src/indexer/dex/uniswap-v3'
import { bandWords, hookFlags, initializedTicks, uniswapV4Decoder, walkDepth } from '../../src/indexer/dex/uniswap-v4'
import { orientTrade } from '../../src/indexer/ingest/day'
import type { RawLog } from '../../src/indexer/rpc/client'

const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f'
const POOL = '0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc'
const ADDR = '0x0000000000000000000000000000000000000abc'

const tokens = new Map<string, TokenInfo>([
  [USDC, { address: USDC, decimals: 6, symbol: 'USDC' }],
  [WETH, { address: WETH, decimals: 18, symbol: 'WETH' }],
  [DAI, { address: DAI, decimals: 18, symbol: 'DAI' }]
])

function pool(partial: Partial<PoolRecord>): PoolRecord {
  return {
    chainId: 1,
    poolId: POOL,
    address: POOL,
    source: 'test',
    kind: 'uniswap-v2',
    tokens: [USDC, WETH],
    feePpm: null,
    createdBlock: 1,
    meta: {},
    ...partial
  }
}

function rawLog(topics: Hex[], data: Hex, address = POOL): RawLog {
  return {
    address: address as Hex,
    topics,
    data,
    blockNumber: '0x10',
    logIndex: '0x2',
    transactionHash: '0x',
    blockTimestamp: '0x64'
  }
}

describe('uniswap v2', () => {
  const abi = parseAbi([
    'event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)'
  ])
  it('decodes the net direction of a swap', () => {
    const topics = encodeEventTopics({ abi, eventName: 'Swap', args: { sender: ADDR, to: ADDR } }) as Hex[]
    const data = encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
      [3_000_000_000n, 0n, 0n, 10n ** 18n]
    )
    const trade = uniswapV2.decodeSwap(rawLog(topics, data), pool({}))
    expect(trade).toMatchObject({
      tokenIn: USDC,
      tokenOut: WETH,
      amountIn: 3_000_000_000n,
      amountOut: 10n ** 18n,
      block: 16,
      timestamp: 100
    })
    const oriented = orientTrade(trade!, tokens)
    // USDC < WETH by address: base USDC, quote WETH.
    expect(oriented).toMatchObject({ token: USDC, quote: WETH, tokenAmount: 3000, quoteAmount: 1 })
  })
})

describe('uniswap v3', () => {
  it('converts sqrtPriceX96 to a decimal-adjusted price', () => {
    // 1 WETH = 3000 USDC: token0 USDC (6), token1 WETH (18); token1 per token0 = 1/3000.
    const sqrt = BigInt(Math.round(Math.sqrt((1 / 3000) * 1e12) * 2 ** 96))
    expect(priceFromSqrtX96(sqrt, 6, 18)).toBeCloseTo(1 / 3000, 10)
  })

  it('decodes signed swap amounts', () => {
    const abi = parseAbi([
      'event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'
    ])
    const topics = encodeEventTopics({ abi, eventName: 'Swap', args: { sender: ADDR, recipient: ADDR } }) as Hex[]
    const data = encodeAbiParameters(
      [{ type: 'int256' }, { type: 'int256' }, { type: 'uint160' }, { type: 'uint128' }, { type: 'int24' }],
      [-3_000_000_000n, 10n ** 18n, 1n, 1n, 0]
    )
    expect(uniswapV3.decodeSwap(rawLog(topics, data), pool({ kind: 'uniswap-v3' }))).toMatchObject({
      tokenIn: WETH,
      tokenOut: USDC,
      amountIn: 10n ** 18n,
      amountOut: 3_000_000_000n
    })
  })
})

describe('curve', () => {
  const words = (values: bigint[]) =>
    encodeAbiParameters(
      values.map(() => ({ type: 'uint256' })),
      values
    )

  it('decodes TokenExchange for both index ABIs and TokenExchangeUnderlying for metapools', () => {
    const plain = pool({
      kind: 'curve',
      tokens: [DAI, USDC, WETH],
      meta: { indexAbi: 'int128', variant: 'stable', lpToken: POOL }
    })
    const trade = curve.decodeSwap(
      rawLog([CURVE_SWAP_TOPICS[0], `0x${'0'.repeat(64)}`], words([0n, 10n ** 18n, 1n, 999_000n])),
      plain
    )
    expect(trade).toMatchObject({ tokenIn: DAI, tokenOut: USDC, amountIn: 10n ** 18n, amountOut: 999_000n })
    const ng = curve.decodeSwap(
      rawLog([CURVE_SWAP_TOPICS[3], `0x${'0'.repeat(64)}`], words([2n, 1n, 0n, 5n, 0n, 0n])),
      plain
    )
    expect(ng).toMatchObject({ tokenIn: WETH, tokenOut: DAI })

    const meta = pool({ kind: 'curve', tokens: [ADDR, '0xlp'], meta: { underlying: [ADDR, DAI, USDC] } })
    const underlying = curve.decodeSwap(
      rawLog([CURVE_SWAP_TOPICS[1], `0x${'0'.repeat(64)}`], words([0n, 5n, 2n, 7n])),
      meta
    )
    expect(underlying).toMatchObject({ tokenIn: ADDR, tokenOut: USDC })
  })

  it('links a metapool whose last coin is a known LP token', () => {
    const base = pool({
      poolId: '0xbase',
      address: '0xbase',
      kind: 'curve',
      tokens: [DAI, USDC],
      meta: { lpToken: '0xlp' }
    })
    const meta = pool({
      poolId: '0xmeta',
      address: '0xmeta',
      kind: 'curve',
      tokens: [ADDR, '0xlp'],
      meta: { lpToken: '0xmeta' }
    })
    const [linked] = linkMetapools([base, meta])
    expect(linked.meta).toMatchObject({ basePool: '0xbase', underlying: [ADDR, DAI, USDC] })
    expect(linkMetapools([base, { ...meta, meta: linked.meta }])).toEqual([])
  })

  it('derives a fee-free spot from both get_dy directions', () => {
    const plain = pool({
      kind: 'curve',
      tokens: [DAI, USDC],
      meta: { indexAbi: 'int128', variant: 'stable', lpToken: POOL }
    })
    const state = { balances: [1_000_000n * 10n ** 18n, 1_000_000n * 10n ** 6n], spot: [], fingerprint: '' }
    // dx = 1000 DAI -> 999.6 USDC (p = 1.0000, fee 0.04%); dx = 1000 USDC -> 999.6 DAI.
    const forward = encodeAbiParameters([{ type: 'uint256' }], [999_600_000n])
    const backward = encodeAbiParameters([{ type: 'uint256' }], [999_600n * 10n ** 15n])
    const spot = curve.decodeQuotes?.(plain, state, [forward, backward], tokens)
    expect(spot?.[0].price).toBeCloseTo(1, 10)
  })
})

describe('balancer v2', () => {
  it('maps pool ids to addresses and computes weighted spot', () => {
    expect(balancerPoolAddress('0x5c6ee304399dbdb9c8ef030ab642b10820db8f56000200000000000000000014')).toBe(
      '0x5c6ee304399dbdb9c8ef030ab642b10820db8f56'
    )
    // 80/20 pool: 800 A and 200 B by value at equal prices -> 1 B per A.
    expect(weightedSpot(800, 0.8, 200, 0.2)).toBeCloseTo(1)
  })

  it('ignores swaps through the pool token itself', () => {
    const decoder = balancerDecoder('0xBA12222222228d8Ba445958a75a0704d566BF2C8')
    const abi = parseAbi([
      'event Swap(bytes32 indexed poolId, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut)'
    ])
    const poolId = `${POOL}000000000000000000000001` as Hex
    const record = pool({ kind: 'balancer-v2', poolId, address: POOL })
    const topics = encodeEventTopics({
      abi,
      eventName: 'Swap',
      args: { poolId, tokenIn: POOL, tokenOut: USDC }
    }) as Hex[]
    const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [1n, 1n])
    const log = rawLog(topics, data, '0xba12222222228d8ba445958a75a0704d566bf2c8')
    expect(decoder.poolIdOf(log)).toBe(poolId)
    expect(decoder.decodeSwap(log, record)).toBeNull()
  })
})

describe('drainedCoins', () => {
  it('flags stableswap coins below 0.5% of the pool and ignores crypto pools', async () => {
    const { drainedCoins } = await import('../../src/indexer/ingest/day')
    const sUSD = '0x57ab1ec28d129707052df4df418d58a2d46d5f51'
    const withSusd = new Map(tokens)
    withSusd.set(sUSD, { address: sUSD, decimals: 18, symbol: 'sUSD' })
    const stable = pool({ kind: 'curve', tokens: [DAI, USDC, sUSD], meta: { variant: 'stable' } })
    const state = {
      balances: [1_949n * 10n ** 18n, 1_948n * 10n ** 6n, 21_000_000_000n * 10n ** 18n],
      spot: [],
      fingerprint: ''
    }
    expect(drainedCoins(stable, state, withSusd)).toEqual([DAI, USDC])
    expect(drainedCoins({ ...stable, meta: { variant: 'crypto' } }, state, withSusd)).toEqual([])
  })
})

describe('uniswap v4', () => {
  const MANAGER = '0x000000000004444c5dc75cb358380d2e3de08a90'
  const decoder = uniswapV4Decoder({ address: MANAGER, stateView: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227' }, WETH)
  const abi = parseAbi([
    'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)'
  ])
  const id = `0x${'ab'.repeat(32)}` as Hex
  const v4pool = (customCurve = false) =>
    pool({
      kind: 'uniswap-v4',
      poolId: id,
      address: id,
      tokens: [USDC, WETH],
      meta: { customCurve, hooks: ADDR, native: [1] }
    })
  const swapLog = (amount0: bigint, amount1: bigint) =>
    rawLog(
      encodeEventTopics({ abi, eventName: 'Swap', args: { id, sender: ADDR } }) as Hex[],
      encodeAbiParameters(
        [
          { type: 'int128' },
          { type: 'int128' },
          { type: 'uint160' },
          { type: 'uint128' },
          { type: 'int24' },
          { type: 'uint24' }
        ],
        [amount0, amount1, 1n, 1n, 0, 500]
      ),
      MANAGER
    )

  it('reads hook permission bits from the hook address', () => {
    expect(hookFlags('0x0000000000000000000000000000000000000000').customCurve).toBe(false)
    expect(hookFlags('0x00000000000000000000000000000000000000c0').customCurve).toBe(false) // before/after swap only
    expect(hookFlags('0x0000000000000000000000000000000000000088').customCurve).toBe(true) // beforeSwapReturnDelta
  })

  it('treats a negative swapper delta as the token paid in', () => {
    expect(decoder.poolIdOf(swapLog(-5n, 7n))).toBe(id)
    expect(decoder.decodeSwap(swapLog(-3_000_000_000n, 10n ** 18n), v4pool())).toMatchObject({
      tokenIn: USDC,
      tokenOut: WETH,
      amountIn: 3_000_000_000n,
      amountOut: 10n ** 18n
    })
    expect(decoder.decodeSwap(swapLog(-3_000_000_000n, 10n ** 18n), v4pool(true))).toBeNull()
  })

  it('walks liquidity across initialized ticks inside the ±1% band', () => {
    const words = new Map([[0, (1n << 5n) | (1n << 20n) | (1n << 200n)]])
    expect(bandWords(10, 1)).toEqual([-1, 0])
    // Tick 200 is outside ±100 of tick 10; the others are returned nearest first.
    expect(initializedTicks(10, 1, words)).toEqual([5, 20])
    const sqrt0 = 2n ** 96n // price 1, tick 0
    const shrink = 1 - 1.0001 ** -50
    // No initialized ticks: the active liquidity spans the whole band.
    const [full0, full1] = walkDepth(sqrt0, 0, 1_000_000n, new Map())
    expect(Number(full0)).toBeCloseTo(1e6 * (1 / 1 - 1.0001 ** -50), -1)
    expect(Number(full1)).toBeCloseTo(1e6 * shrink, -1)
    // A position ending 10 ticks above (net -L when crossed upward) leaves nothing beyond it.
    const [above] = walkDepth(sqrt0, 0, 1_000_000n, new Map([[10, -1_000_000n]]))
    expect(Number(above)).toBeCloseTo(1e6 * (1 - 1.0001 ** -5), -1)
    // A second position starting there (net +L) restores depth to the band edge.
    const [both] = walkDepth(sqrt0, 0, 1_000_000n, new Map([[10, 0n]]))
    expect(Number(both)).toBeCloseTo(Number(full0), -1)
  })
})
