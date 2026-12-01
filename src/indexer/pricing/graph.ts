import type { PricingOptions } from '../config'
import { confidenceScore, weightedMedian } from './quality'

/** One tradable pair inside one pool on one day. Prices are `b` units per `a`. */
export interface PairEdge {
  poolId: string
  a: string
  b: string
  /** Close-block marginal price, if the pool state gives one. */
  spot: number | null
  /** Today's filtered VWAP, if the pair traded. */
  vwap: number | null
  volumeA: number
  volumeB: number
  trades: number
  /** Close balances in token units (null when unknown). */
  balanceA: number | null
  balanceB: number | null
  stateChanged: boolean
}

export interface AnchorPrice {
  token: string
  price: number
  confidence: number
  source: string
  /** 'bridged': mainnet Chainlink price carried to a canonical bridged token. */
  method?: 'chainlink' | 'bridged'
  bridgeFactor?: number
}

export interface Candidate {
  poolId: string
  quote: string
  price: number
  /** USD value of the quote side in this pool. */
  quoteUsd: number
  baseUsd: number
  /**
   * The smaller of the two sides in USD (the quote side alone when the base
   * balance is unknown). It is the floor test and the weight: a pool holding
   * billions of one coin and dust of the other is shallow, whichever side is priced.
   */
  depthUsd: number
  method: 'dex-spot' | 'dex-vwap'
  traded: boolean
  stateChanged: boolean
  tradeSpotGap: number | null
}

export interface TokenPrice {
  token: string
  price: number
  confidence: number
  hops: number
  method: 'chainlink' | 'bridged' | 'dex-spot' | 'dex-vwap'
  /** Two-sided depth of the pools that produced the price: sum of 2 x the smaller side. */
  liquidityUsd: number
  sourcePools: string[]
  candidates: number
  keptCandidates: number
  /** DEX-only price for anchors, from pools against other anchors. */
  dexPrice?: number | null
  dexConfidence?: number | null
  factors?: Record<string, number>
}

interface Combined {
  price: number
  kept: Candidate[]
  dispersion: number
  keptWeightShare: number
}

/** Depth-weighted mean of the candidates within `tolerance` of the depth-weighted median. */
export function combineCandidates(candidates: Candidate[], tolerance: number): Combined | null {
  const center = weightedMedian(candidates.map((candidate) => ({ value: candidate.price, weight: candidate.depthUsd })))
  if (center === null || center <= 0) return null
  const kept = candidates.filter((candidate) => Math.abs(candidate.price / center - 1) <= tolerance)
  if (kept.length === 0) return null
  const totalWeight = candidates.reduce((sum, candidate) => sum + candidate.depthUsd, 0)
  const keptWeight = kept.reduce((sum, candidate) => sum + candidate.depthUsd, 0)
  const price = kept.reduce((sum, candidate) => sum + candidate.price * candidate.depthUsd, 0) / keptWeight
  const variance =
    kept.reduce((sum, candidate) => sum + candidate.depthUsd * (candidate.price - price) ** 2, 0) / keptWeight
  return { price, kept, dispersion: Math.sqrt(variance) / price, keptWeightShare: keptWeight / totalWeight }
}

/** The candidate a priced `quote` gives the other token of `edge`, or null if the pool is too shallow. */
export function candidateFrom(
  edge: PairEdge,
  quote: string,
  quotePrice: number,
  floorUsd: number,
  /** The base token's independently known price, when it has one (anchors); otherwise the candidate price values it. */
  knownBasePrice?: number
): Candidate | null {
  const quoteIsB = edge.b === quote
  const quoteBalance = quoteIsB ? edge.balanceB : edge.balanceA
  const baseBalance = quoteIsB ? edge.balanceA : edge.balanceB
  if (quoteBalance === null || !(quoteBalance > 0)) return null
  const quoteUsd = quoteBalance * quotePrice
  if (quoteUsd < floorUsd) return null
  const rate = edge.spot ?? edge.vwap
  if (rate === null || !(rate > 0) || !Number.isFinite(rate)) return null
  // rate is b per a. The base's price in USD:
  const price = quoteIsB ? quotePrice * rate : quotePrice / rate
  if (!Number.isFinite(price) || price <= 0) return null
  const baseUsd = baseBalance !== null && baseBalance >= 0 ? baseBalance * (knownBasePrice ?? price) : null
  const depthUsd = baseUsd === null ? quoteUsd : Math.min(quoteUsd, baseUsd)
  if (depthUsd < floorUsd) return null
  return {
    poolId: edge.poolId,
    quote,
    price,
    quoteUsd,
    baseUsd: baseUsd ?? 0,
    depthUsd,
    method: edge.spot !== null ? 'dex-spot' : 'dex-vwap',
    traded: edge.trades > 0,
    stateChanged: edge.stateChanged,
    tradeSpotGap: edge.spot !== null && edge.vwap !== null ? Math.abs(edge.vwap / edge.spot - 1) : null
  }
}

function score(
  token: string,
  combined: Combined,
  hops: number,
  candidateCount: number,
  parentConfidence: (quote: string) => number,
  options: PricingOptions
): TokenPrice {
  const depthUsd = combined.kept.reduce((sum, candidate) => sum + candidate.depthUsd, 0)
  const dominant = combined.kept.reduce((best, candidate) => (candidate.depthUsd > best.depthUsd ? candidate : best))
  const parent =
    combined.kept.reduce((sum, candidate) => sum + candidate.depthUsd * parentConfidence(candidate.quote), 0) / depthUsd
  const { confidence, factors } = confidenceScore({
    liquidityUsd: depthUsd,
    liquidityFloorUsd: options.liquidityFloorUsd,
    hops,
    candidates: candidateCount,
    dispersion: combined.dispersion,
    keptWeightShare: combined.keptWeightShare,
    traded: combined.kept.some((candidate) => candidate.traded),
    stateChanged: combined.kept.some((candidate) => candidate.stateChanged),
    tradeSpotGap: dominant.tradeSpotGap,
    parentConfidence: parent
  })
  return {
    token,
    price: combined.price,
    confidence,
    hops,
    method: combined.kept.some((candidate) => candidate.method === 'dex-spot') ? 'dex-spot' : 'dex-vwap',
    // Two-sided depth: 2x the smaller side of each pool used.
    liquidityUsd: combined.kept.reduce((sum, candidate) => sum + 2 * candidate.depthUsd, 0),
    sourcePools: [...new Set(combined.kept.map((candidate) => candidate.poolId))],
    candidates: candidateCount,
    keptCandidates: combined.kept.length,
    factors
  }
}

/**
 * Breadth-first USD propagation. Hop 0 is the Chainlink anchors; at hop n a
 * token is priced from pools pairing it with tokens priced at hops < n whose
 * priced side holds at least the liquidity floor, combined liquidity-weighted.
 * A token priced below `minPropagationConfidence` is emitted but prices nothing.
 */
/** Anchor confidence factor when no pool above the floor corroborates the feed. */
export const ORACLE_ONLY_FACTOR = 0.6

/** Anchor confidence factor from the gap between the DEX-only price and the feed. */
export function anchorAgreement(gap: number): number {
  const abs = Math.abs(gap)
  return abs <= 0.02 ? 1 : abs <= 0.1 ? 0.8 : 0.5
}

export function priceGraph(
  anchors: AnchorPrice[],
  edges: PairEdge[],
  options: PricingOptions
): Map<string, TokenPrice> {
  const priced = new Map<string, TokenPrice>()
  for (const anchor of anchors) {
    priced.set(anchor.token, {
      token: anchor.token,
      price: anchor.price,
      confidence: anchor.confidence,
      hops: 0,
      method: anchor.method ?? 'chainlink',
      liquidityUsd: 0,
      sourcePools: [anchor.source],
      candidates: 1,
      keptCandidates: 1
    })
  }

  const byToken = new Map<string, PairEdge[]>()
  for (const edge of edges) {
    for (const token of [edge.a, edge.b]) {
      const list = byToken.get(token)
      if (list) list.push(edge)
      else byToken.set(token, [edge])
    }
  }
  const confidenceOf = (token: string) => priced.get(token)?.confidence ?? 0

  // DEX corroboration of each anchor, from pools against other anchors. It runs before propagation so
  // children inherit the adjusted confidence: an oracle price with no on-chain liquidity behind it, or one
  // the pools disagree with, is not a 1.0 price.
  const anchorSet = new Set(anchors.map((anchor) => anchor.token))
  const feedConfidence = new Map(anchors.map((anchor) => [anchor.token, anchor.confidence]))
  for (const anchor of anchors) {
    const list: Candidate[] = []
    for (const edge of byToken.get(anchor.token) ?? []) {
      const quote = edge.a === anchor.token ? edge.b : edge.a
      if (!anchorSet.has(quote) || quote === anchor.token) continue
      const quotePrice = anchors.find((item) => item.token === quote) as AnchorPrice
      const candidate = candidateFrom(edge, quote, quotePrice.price, options.liquidityFloorUsd, anchor.price)
      if (candidate) list.push(candidate)
    }
    const combined = combineCandidates(list, options.agreementTolerance)
    const entry = priced.get(anchor.token) as TokenPrice
    const base = feedConfidence.get(anchor.token) ?? 1
    if (combined) {
      const dex = score(anchor.token, combined, 1, list.length, (token) => feedConfidence.get(token) ?? 0, options)
      entry.dexPrice = dex.price
      entry.dexConfidence = dex.confidence
      entry.liquidityUsd = dex.liquidityUsd
      entry.sourcePools = [...entry.sourcePools, ...dex.sourcePools]
      entry.confidence = base * anchorAgreement(dex.price / anchor.price - 1)
      entry.factors = {
        feed: base,
        dexAgreement: anchorAgreement(dex.price / anchor.price - 1),
        ...(anchor.bridgeFactor ? { bridge: anchor.bridgeFactor } : {})
      }
    } else {
      entry.confidence = base * ORACLE_ONLY_FACTOR
      entry.factors = {
        feed: base,
        oracleOnly: ORACLE_ONLY_FACTOR,
        ...(anchor.bridgeFactor ? { bridge: anchor.bridgeFactor } : {})
      }
    }
  }

  let frontier = new Set(anchors.map((anchor) => anchor.token))
  for (let hop = 1; hop <= options.maxHops && frontier.size > 0; hop += 1) {
    const candidates = new Map<string, Candidate[]>()
    for (const quote of frontier) {
      const quotePrice = priced.get(quote)
      if (!quotePrice || quotePrice.confidence < options.minPropagationConfidence) continue
      for (const edge of byToken.get(quote) ?? []) {
        const base = edge.a === quote ? edge.b : edge.a
        if (priced.has(base)) continue
        const candidate = candidateFrom(edge, quote, quotePrice.price, options.liquidityFloorUsd)
        if (!candidate) continue
        const list = candidates.get(base)
        if (list) list.push(candidate)
        else candidates.set(base, [candidate])
      }
    }
    // Tokens priced at earlier hops also feed later hops: each hop only adds new tokens.
    const next = new Set<string>()
    for (const [token, list] of candidates) {
      const combined = combineCandidates(list, options.agreementTolerance)
      if (!combined) continue
      priced.set(token, score(token, combined, hop, list.length, confidenceOf, options))
      next.add(token)
    }
    frontier = next
  }

  return priced
}
