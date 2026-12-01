import type { TradeFilterOptions } from '../config'

export function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** Weighted median: the smallest value whose cumulative weight reaches half the total. */
export function weightedMedian(items: Array<{ value: number; weight: number }>): number | null {
  const valid = items.filter((item) => Number.isFinite(item.value) && item.weight > 0)
  if (valid.length === 0) return null
  valid.sort((a, b) => a.value - b.value)
  const half = valid.reduce((sum, item) => sum + item.weight, 0) / 2
  let cumulative = 0
  for (const item of valid) {
    cumulative += item.weight
    if (cumulative >= half) return item.value
  }
  return valid[valid.length - 1].value
}

/** A swap leg normalized to one orientation of a pool pair. */
export interface PairTrade {
  /** Quote units per base unit. */
  price: number
  baseAmount: number
  quoteAmount: number
  /** USD notional when either side had a previous-day price; null otherwise. */
  usd: number | null
}

export type DropReason = 'dust' | 'outsized' | 'median-band' | 'mad'

export interface FilterContext {
  /** Median of the pair's daily VWAPs over the previous 7 days, if any. */
  referenceMedian: number | null
  /** The pool's TVL at the previous close, if known. */
  poolTvlUsd: number | null
}

/**
 * Dune-style trade cleaning for one pool pair and one day:
 * 1. dust: notional below `dustUsd` (prices of tiny trades are dominated by rounding and fees);
 * 2. outsized: notional above `maxPoolShare` of pool TVL (execution price is mostly slippage);
 * 3. band: price outside [ref / band, ref * band] around the 7-day median (today's median before history exists);
 * 4. MAD: robust z-score above `madCutoff` among the survivors.
 * Rules needing USD skip trades whose notional is unknown rather than guessing.
 */
export function filterTrades(
  trades: PairTrade[],
  context: FilterContext,
  options: TradeFilterOptions
): { kept: PairTrade[]; dropped: Record<DropReason, number> } {
  const dropped: Record<DropReason, number> = { dust: 0, outsized: 0, 'median-band': 0, mad: 0 }
  let kept = trades.filter((trade) => Number.isFinite(trade.price) && trade.price > 0)
  kept = kept.filter((trade) => {
    if (trade.usd !== null && trade.usd < options.dustUsd) {
      dropped.dust += 1
      return false
    }
    if (trade.usd !== null && context.poolTvlUsd && trade.usd > context.poolTvlUsd * options.maxPoolShare) {
      dropped.outsized += 1
      return false
    }
    return true
  })
  const reference = context.referenceMedian ?? median(kept.map((trade) => trade.price))
  if (reference && reference > 0) {
    kept = kept.filter((trade) => {
      const ok = trade.price <= reference * options.medianBand && trade.price >= reference / options.medianBand
      if (!ok) dropped['median-band'] += 1
      return ok
    })
  }
  if (kept.length >= 5) {
    const center = median(kept.map((trade) => trade.price)) as number
    const mad = median(kept.map((trade) => Math.abs(trade.price - center))) as number
    if (mad > 0) {
      kept = kept.filter((trade) => {
        const ok = Math.abs(trade.price - center) / (1.4826 * mad) <= options.madCutoff
        if (!ok) dropped.mad += 1
        return ok
      })
    }
  }
  return { kept, dropped }
}

export interface ConfidenceInputs {
  /** USD value of the priced quote side across the pools used. */
  liquidityUsd: number
  liquidityFloorUsd: number
  hops: number
  candidates: number
  /** Weighted relative standard deviation of the kept candidates. */
  dispersion: number
  /** Share of candidate weight that survived the agreement filter. */
  keptWeightShare: number
  /** A source pool traded today. */
  traded: boolean
  /** A source pool's state changed since the previous close. */
  stateChanged: boolean
  /** |VWAP / close spot - 1| for the dominant pool, when both exist. */
  tradeSpotGap: number | null
  /** Confidence of the quote tokens the price was propagated from (weighted). */
  parentConfidence: number
}

const HOP_SCORE = [1, 1, 0.9, 0.8, 0.65, 0.5]

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/**
 * Confidence in [0, 1] as a product of independent penalties. Each factor is
 * reported in `details` so a reader can see why a price scored low.
 */
export function confidenceScore(inputs: ConfidenceInputs): { confidence: number; factors: Record<string, number> } {
  // $20k (the floor) -> 0.3, $20M -> 1.0 on a log scale.
  const depth = clamp01(Math.log10(Math.max(inputs.liquidityUsd, 1) / inputs.liquidityFloorUsd) / 3)
  const liquidity = 0.3 + 0.7 * depth
  const hops = HOP_SCORE[Math.min(inputs.hops, HOP_SCORE.length - 1)]
  const agreement =
    inputs.candidates >= 2 ? clamp01(1 - inputs.dispersion / 0.05) * 0.4 + 0.6 * clamp01(inputs.keptWeightShare) : 0.75
  const freshness = inputs.traded ? 1 : inputs.stateChanged ? 0.85 : 0.5
  const consistency = inputs.tradeSpotGap === null ? 0.9 : 1 - 0.5 * clamp01(inputs.tradeSpotGap / 0.1)
  const parent = Math.sqrt(clamp01(inputs.parentConfidence))
  const factors = { liquidity, hops, agreement, freshness, consistency, parent }
  const confidence = clamp01(liquidity * hops * agreement * freshness * consistency * parent)
  return { confidence: Math.round(confidence * 1e4) / 1e4, factors }
}

/** Fixed order of confidence factors as stored in daily_prices.factors (NaN when a factor does not apply). */
export const CONFIDENCE_FACTORS = [
  'liquidity',
  'hops',
  'agreement',
  'freshness',
  'consistency',
  'parent',
  'feed',
  'dexAgreement',
  'oracleOnly',
  'bridge'
] as const

export function factorsArray(factors: Record<string, number>): number[] {
  return CONFIDENCE_FACTORS.map((name) => factors[name] ?? Number.NaN)
}
