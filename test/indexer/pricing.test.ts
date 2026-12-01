import { describe, expect, it } from 'vitest'
import { DEFAULT_PRICING, DEFAULT_TRADE_FILTERS } from '../../src/indexer/config'
import { candidateFrom, combineCandidates, type PairEdge, priceGraph } from '../../src/indexer/pricing/graph'
import {
  confidenceScore,
  filterTrades,
  median,
  type PairTrade,
  weightedMedian
} from '../../src/indexer/pricing/quality'

const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
const TOKEN = '0x1111111111111111111111111111111111111111'
const CHILD = '0x2222222222222222222222222222222222222222'

function edge(partial: Partial<PairEdge> & Pick<PairEdge, 'poolId' | 'a' | 'b'>): PairEdge {
  return {
    spot: null,
    vwap: null,
    volumeA: 0,
    volumeB: 0,
    trades: 0,
    balanceA: null,
    balanceB: null,
    stateChanged: false,
    ...partial
  }
}

describe('medians', () => {
  it('computes plain and weighted medians', () => {
    expect(median([3, 1, 2])).toBe(2)
    expect(median([1, 2, 3, 4])).toBe(2.5)
    expect(median([])).toBeNull()
    expect(
      weightedMedian([
        { value: 1, weight: 1 },
        { value: 10, weight: 5 },
        { value: 100, weight: 1 }
      ])
    ).toBe(10)
  })
})

describe('filterTrades', () => {
  const trade = (price: number, usd: number | null = 1_000): PairTrade => ({
    price,
    baseAmount: 1,
    quoteAmount: price,
    usd
  })

  it('drops dust, outsized trades, prices beyond 3x of the 7-day median and MAD outliers', () => {
    const trades = [
      trade(100),
      trade(101),
      trade(99),
      trade(100.5),
      trade(99.5),
      trade(100, 2), // dust
      trade(100, 500_000), // > 10% of a $1M pool
      trade(400), // > 3x reference
      trade(130) // inside the band, but a MAD outlier
    ]
    const { kept, dropped } = filterTrades(
      trades,
      { referenceMedian: 100, poolTvlUsd: 1_000_000 },
      DEFAULT_TRADE_FILTERS
    )
    expect(kept.map((t) => t.price)).toEqual([100, 101, 99, 100.5, 99.5])
    expect(dropped).toEqual({ dust: 1, outsized: 1, 'median-band': 1, mad: 1 })
  })

  it('uses the day median when there is no history and skips USD rules without a notional', () => {
    const { kept, dropped } = filterTrades(
      [trade(1, null), trade(1.1, null), trade(50, null)],
      { referenceMedian: null, poolTvlUsd: null },
      DEFAULT_TRADE_FILTERS
    )
    expect(kept.map((t) => t.price)).toEqual([1, 1.1])
    expect(dropped['median-band']).toBe(1)
  })
})

describe('confidenceScore', () => {
  const base = {
    liquidityUsd: 20_000_000,
    liquidityFloorUsd: 20_000,
    hops: 1,
    candidates: 3,
    dispersion: 0,
    keptWeightShare: 1,
    traded: true,
    stateChanged: true,
    tradeSpotGap: 0,
    parentConfidence: 1
  }
  it('is 1 for a deep, agreeing, traded one-hop price and falls with each penalty', () => {
    expect(confidenceScore(base).confidence).toBe(1)
    expect(confidenceScore({ ...base, liquidityUsd: 20_000 }).confidence).toBeCloseTo(0.3)
    expect(confidenceScore({ ...base, traded: false, stateChanged: false }).confidence).toBe(0.5)
    expect(confidenceScore({ ...base, hops: 4 }).confidence).toBe(0.65)
    expect(confidenceScore({ ...base, dispersion: 0.05, keptWeightShare: 0.5 }).confidence).toBeCloseTo(0.3)
  })
})

describe('candidateFrom / combineCandidates', () => {
  it('requires the priced side to hold the liquidity floor and orients the rate', () => {
    // a = TOKEN, b = USDC: 2 USDC per TOKEN.
    const deep = edge({ poolId: 'p', a: TOKEN, b: USDC, spot: 2, balanceA: 50_000, balanceB: 100_000 })
    expect(candidateFrom(deep, USDC, 1, 20_000)?.price).toBe(2)
    const shallow = { ...deep, balanceB: 10_000 }
    expect(candidateFrom(shallow, USDC, 1, 20_000)).toBeNull()
    // Pricing USDC from TOKEN at $2 inverts the rate.
    expect(candidateFrom(deep, TOKEN, 2, 20_000)?.price).toBeCloseTo(1)
    // A pool with a huge priced side and dust of the other is shallow.
    const lopsided = { ...deep, balanceA: 100, balanceB: 10_000_000_000 }
    expect(candidateFrom(lopsided, USDC, 1, 20_000)).toBeNull()
  })

  it('drops candidates far from the weighted median and weights the rest by liquidity', () => {
    const make = (price: number, quoteUsd: number) => ({
      poolId: `${price}`,
      quote: USDC,
      price,
      quoteUsd,
      baseUsd: quoteUsd,
      depthUsd: quoteUsd,
      method: 'dex-spot' as const,
      traded: true,
      stateChanged: true,
      tradeSpotGap: null
    })
    const combined = combineCandidates([make(1, 300), make(1.02, 100), make(5, 50)], 0.05)
    expect(combined?.kept.length).toBe(2)
    expect(combined?.price).toBeCloseTo(1.005)
    expect(combined?.keptWeightShare).toBeCloseTo(400 / 450)
  })
})

describe('priceGraph', () => {
  it('propagates breadth-first from anchors through deep pools only', () => {
    const edges = [
      edge({
        poolId: 'weth-usdc',
        a: USDC,
        b: WETH,
        spot: 1 / 3000,
        balanceA: 10_000_000,
        balanceB: 3_333,
        trades: 10,
        volumeA: 1,
        volumeB: 1
      }),
      edge({
        poolId: 'token-weth',
        a: TOKEN,
        b: WETH,
        spot: 0.001,
        balanceA: 1_000_000,
        balanceB: 1_000,
        trades: 3,
        volumeA: 1,
        volumeB: 1
      }),
      edge({ poolId: 'child-token', a: TOKEN, b: CHILD, spot: 4, balanceA: 100_000, balanceB: 400_000 }),
      edge({ poolId: 'dust', a: CHILD, b: USDC, spot: 100, balanceA: 1, balanceB: 100 })
    ]
    const priced = priceGraph(
      [
        { token: USDC, price: 1, confidence: 1, source: 'chainlink:usdc' },
        { token: WETH, price: 3000, confidence: 1, source: 'chainlink:eth' }
      ],
      edges,
      DEFAULT_PRICING
    )
    expect(priced.get(TOKEN)?.price).toBeCloseTo(3)
    expect(priced.get(TOKEN)?.hops).toBe(1)
    expect(priced.get(TOKEN)?.sourcePools).toEqual(['token-weth'])
    // CHILD is reachable directly from USDC only through a dust pool; it is priced at hop 2 via TOKEN.
    expect(priced.get(CHILD)?.price).toBeCloseTo(0.75)
    expect(priced.get(CHILD)?.hops).toBe(2)
    expect(priced.get(CHILD)?.confidence).toBeLessThan(priced.get(TOKEN)?.confidence as number)
    // Anchors keep the Chainlink price and also report the DEX-implied one.
    expect(priced.get(WETH)?.price).toBe(3000)
    expect(priced.get(WETH)?.dexPrice).toBeCloseTo(3000)
  })

  it('lowers anchor confidence when no pool corroborates the feed or the pools disagree', () => {
    const SUSD = '0x57ab1ec28d129707052df4df418d58a2d46d5f51'
    const priced = priceGraph(
      [
        { token: USDC, price: 1, confidence: 1, source: 'chainlink:usdc' },
        { token: WETH, price: 3000, confidence: 1, source: 'chainlink:eth' },
        { token: SUSD, price: 0.37, confidence: 1, source: 'chainlink:susd' }
      ],
      // WETH/USDC pool says 3200: 6.7% above the feed.
      [edge({ poolId: 'weth-usdc', a: USDC, b: WETH, spot: 1 / 3200, balanceA: 10_000_000, balanceB: 3_000 })],
      DEFAULT_PRICING
    )
    expect(priced.get(SUSD)?.confidence).toBe(0.6)
    expect(priced.get(SUSD)?.liquidityUsd).toBe(0)
    expect(priced.get(WETH)?.confidence).toBe(0.8)
  })
})
