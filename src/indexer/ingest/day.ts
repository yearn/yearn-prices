import { createHash } from 'node:crypto'
import type { Hex } from 'viem'
import {
  ACTIVE_POOL_LOOKBACK_DAYS,
  DEFAULT_PRICING,
  DEFAULT_TRADE_FILTERS,
  type DexKind,
  type IndexerChainConfig,
  type PricingOptions,
  type TradeFilterOptions
} from '../config'
import { type BarRow, type DailyPriceRow, epochDay, type IndexerStore, type PoolDayRow } from '../db/store'
import type { CurveMeta } from '../dex/curve'
import { decodersForChain } from '../dex/index'
import { type DexDecoder, type PoolRecord, type PoolState, type TokenInfo, type Trade, toUnits } from '../dex/types'
import { readAnchors } from '../pricing/anchors'
import { type PairEdge, priceGraph } from '../pricing/graph'
import { factorsArray, filterTrades, type PairTrade } from '../pricing/quality'
import { findBlockAtOrBefore } from '../rpc/blocks'
import type { IndexerRpc } from '../rpc/client'
import { fetchLogsAdaptive } from '../rpc/logs'
import { multicall } from '../rpc/multicall'
import { resolveLazyPools } from './lazy-pools'
import { ensureTokens } from './tokens'

const DAY = 86_400

export interface DayContext {
  rpc: IndexerRpc
  store: IndexerStore
  chain: IndexerChainConfig
  /** Tokens whose pools always get a close-state read, traded or not (the validation targets). */
  watchlist: string[]
  pricing?: PricingOptions
  filters?: TradeFilterOptions
  /** Mainnet RPC for bridged anchors on other chains. */
  mainnet?: IndexerRpc
  /** Shared across days: pool and token lookups. */
  poolCache: Map<string, PoolRecord | null>
  tokenCache: Map<string, TokenInfo>
  log?: (message: string) => void
}

export interface DayStats {
  [key: string]: unknown
  closeBlock: number
  firstBlock: number
  logs: number
  trades: number
  keptTrades: number
  dropped: Record<string, number>
  activePools: number
  statesRead: number
  anchors: number
  rejectedAnchors: Array<{ token: string; reason: string }>
  pricedTokens: number
  confidentTokens: number
  rpc: ReturnType<IndexerRpc['metrics']['snapshot']>
  ms: Record<string, number>
  logSpan: number
}

export function dayString(dayStart: number): string {
  return new Date(dayStart * 1000).toISOString().slice(0, 10)
}

export function dayStartOf(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) / 1000
}

/** Orients a trade to the stored pair (token < quote by address). */
export function orientTrade(
  trade: Trade,
  tokens: Map<string, TokenInfo>
): { token: string; quote: string; tokenAmount: number; quoteAmount: number } | null {
  const din = tokens.get(trade.tokenIn)?.decimals
  const dout = tokens.get(trade.tokenOut)?.decimals
  if (din === null || din === undefined || dout === null || dout === undefined) return null
  const amountIn = toUnits(trade.amountIn, din)
  const amountOut = toUnits(trade.amountOut, dout)
  if (!(amountIn > 0) || !(amountOut > 0)) return null
  return trade.tokenIn < trade.tokenOut
    ? { token: trade.tokenIn, quote: trade.tokenOut, tokenAmount: amountIn, quoteAmount: amountOut }
    : { token: trade.tokenOut, quote: trade.tokenIn, tokenAmount: amountOut, quoteAmount: amountIn }
}

/** Fetches, decodes and filters one day's swaps, then returns hourly bars. */
async function ingestTrades(
  context: DayContext,
  decoders: Map<DexKind, DexDecoder>,
  firstBlock: number,
  closeBlock: number,
  dayStart: number,
  prevPrices: Map<string, number>,
  prevTvl: Map<string, number>,
  initialSpan: number
): Promise<{
  bars: BarRow[]
  logs: number
  trades: number
  kept: number
  dropped: Record<string, number>
  span: number
}> {
  const { rpc, store, chain } = context
  const topics = [...new Set([...decoders.values()].flatMap((decoder) => decoder.swapTopics))]
  const topicDecoders = new Map<string, DexDecoder>()
  for (const decoder of decoders.values()) for (const topic of decoder.swapTopics) topicDecoders.set(topic, decoder)

  const trades: Trade[] = []
  let logCount = 0
  const span = await fetchLogsAdaptive(
    rpc,
    { topics: [topics as Hex[]] },
    firstBlock,
    closeBlock,
    { initialSpan, maxSpan: 10_000, targetLogs: 6_000 },
    async (logs) => {
      logCount += logs.length
      const matched: Array<{ decoder: DexDecoder; poolId: string; log: (typeof logs)[number] }> = []
      for (const log of logs) {
        const decoder = topicDecoders.get(log.topics[0])
        const poolId = decoder?.poolIdOf(log)
        if (decoder && poolId) matched.push({ decoder, poolId, log })
      }
      const unknown = [...new Set(matched.map((item) => item.poolId))].filter((id) => !context.poolCache.has(id))
      if (unknown.length) {
        const found = await store.poolsById(chain.chainId, unknown)
        for (const id of unknown) context.poolCache.set(id, null)
        for (const pool of found) context.poolCache.set(pool.poolId, pool)
        if (chain.lazyDiscovery) {
          const lazy = await resolveLazyPools(
            rpc,
            chain,
            matched
              .filter(
                (item) =>
                  context.poolCache.get(item.poolId) === null &&
                  (item.decoder.kind === 'uniswap-v2' || item.decoder.kind === 'uniswap-v3')
              )
              .map((item) => ({ poolId: item.poolId, kind: item.decoder.kind as 'uniswap-v2' | 'uniswap-v3' }))
              .filter((item, index, list) => list.findIndex((other) => other.poolId === item.poolId) === index),
            closeBlock
          )
          if (lazy.length) {
            await store.upsertPools(lazy)
            for (const pool of await store.poolsById(
              chain.chainId,
              lazy.map((item) => item.poolId)
            ))
              context.poolCache.set(pool.poolId, pool)
          }
        }
      }
      for (const { decoder, poolId, log } of matched) {
        const pool = context.poolCache.get(poolId)
        // Same topic, unknown emitter: another fork or a contract we do not index.
        if (!pool || pool.kind !== decoder.kind) continue
        try {
          const trade = decoder.decodeSwap(log, pool)
          if (trade) trades.push(trade)
        } catch {
          // Malformed log under this ABI (e.g. a different event sharing the topic); not a trade.
        }
      }
    }
  )

  const tokens = await ensureTokens(
    rpc,
    store,
    chain,
    trades.flatMap((trade) => [trade.tokenIn, trade.tokenOut]),
    closeBlock,
    context.tokenCache
  )

  // Group by pool pair.
  type Tagged = PairTrade & { hour: number; block: number; order: number }
  const groups = new Map<string, { poolId: string; token: string; quote: string; trades: Tagged[] }>()
  for (const trade of trades) {
    const oriented = orientTrade(trade, tokens)
    if (!oriented) continue
    const key = `${trade.poolId}|${oriented.token}|${oriented.quote}`
    const timestamp = trade.timestamp || dayStart
    const usdCandidates = [
      prevPrices.has(oriented.token) ? oriented.tokenAmount * (prevPrices.get(oriented.token) as number) : null,
      prevPrices.has(oriented.quote) ? oriented.quoteAmount * (prevPrices.get(oriented.quote) as number) : null
    ].filter((value): value is number => value !== null)
    const tagged: Tagged = {
      price: oriented.quoteAmount / oriented.tokenAmount,
      baseAmount: oriented.tokenAmount,
      quoteAmount: oriented.quoteAmount,
      usd: usdCandidates.length ? Math.max(...usdCandidates) : null,
      hour: Math.floor(Math.min(Math.max(timestamp, dayStart), dayStart + DAY - 1) / 3600) * 3600,
      block: trade.block,
      order: trade.block * 100_000 + trade.logIndex
    }
    const group = groups.get(key)
    if (group) group.trades.push(tagged)
    else groups.set(key, { poolId: trade.poolId, token: oriented.token, quote: oriented.quote, trades: [tagged] })
  }

  // 7-day median reference per pair from stored daily VWAPs.
  const history = await store.pairMedianVwaps(
    chain.chainId,
    dayStart - 7 * DAY,
    dayStart,
    [...groups.values()].map((group) => group.poolId)
  )
  const historyByPair = new Map<string, number>()
  for (const row of history) {
    const value = Number(row.median)
    if (value > 0) historyByPair.set(`${row.poolId}|${row.token}|${row.quote}`, value)
  }

  const filters = context.filters ?? DEFAULT_TRADE_FILTERS
  const dropped: Record<string, number> = { dust: 0, outsized: 0, 'median-band': 0, mad: 0 }
  const bars: BarRow[] = []
  let kept = 0
  for (const [key, group] of groups) {
    const result = filterTrades(
      group.trades,
      { referenceMedian: historyByPair.get(key) ?? null, poolTvlUsd: prevTvl.get(group.poolId) ?? null },
      filters
    )
    for (const [reason, n] of Object.entries(result.dropped)) dropped[reason] += n
    kept += result.kept.length
    const byHour = new Map<number, { all: number; kept: Tagged[] }>()
    for (const trade of group.trades) {
      const entry = byHour.get(trade.hour) ?? { all: 0, kept: [] }
      entry.all += 1
      byHour.set(trade.hour, entry)
    }
    for (const trade of result.kept as Tagged[]) byHour.get(trade.hour)?.kept.push(trade)
    for (const [hour, entry] of byHour) {
      const last = entry.kept.reduce<Tagged | null>(
        (best, trade) => (!best || trade.order > best.order ? trade : best),
        null
      )
      bars.push({
        poolId: group.poolId,
        hour,
        token: group.token,
        quote: group.quote,
        volumeToken: entry.kept.reduce((sum, trade) => sum + trade.baseAmount, 0),
        volumeQuote: entry.kept.reduce((sum, trade) => sum + trade.quoteAmount, 0),
        tradeCount: entry.kept.length,
        droppedCount: entry.all - entry.kept.length,
        lastPrice: last?.price ?? null
      })
    }
  }
  return { bars, logs: logCount, trades: trades.length, kept, dropped, span }
}

/** Reads close state for `pools` in two Multicall phases (phase 2: Curve get_dy from phase 1 balances). */
async function readStates(
  context: DayContext,
  decoders: Map<DexKind, DexDecoder>,
  pools: PoolRecord[],
  block: number,
  tokens: Map<string, TokenInfo>
): Promise<Map<string, PoolState>> {
  const plans = pools.map((pool) => {
    const decoder = decoders.get(pool.kind) as DexDecoder
    return { pool, decoder, calls: decoder.stateCalls(pool) }
  })
  const results = await multicall(
    context.rpc,
    context.chain.multicall,
    plans.flatMap((plan) => plan.calls),
    block
  )
  const states = new Map<string, PoolState>()
  let offset = 0
  for (const plan of plans) {
    const slice = results.slice(offset, offset + plan.calls.length)
    offset += plan.calls.length
    const state = plan.decoder.decodeState(plan.pool, slice, tokens)
    if (state) states.set(plan.pool.poolId, state)
  }

  const phase2 = plans
    .filter((plan) => plan.decoder.quoteCalls && states.has(plan.pool.poolId))
    .map((plan) => ({
      ...plan,
      calls: plan.decoder.quoteCalls?.(plan.pool, states.get(plan.pool.poolId) as PoolState) ?? []
    }))
  const quoteResults = await multicall(
    context.rpc,
    context.chain.multicall,
    phase2.flatMap((plan) => plan.calls),
    block
  )
  offset = 0
  for (const plan of phase2) {
    const slice = quoteResults.slice(offset, offset + plan.calls.length)
    offset += plan.calls.length
    const state = states.get(plan.pool.poolId) as PoolState
    state.spot.push(...(plan.decoder.decodeQuotes?.(plan.pool, state, slice, tokens) ?? []))
  }

  const phase3 = plans
    .filter((plan) => plan.decoder.depthCalls && states.has(plan.pool.poolId))
    .map((plan) => ({
      ...plan,
      calls: plan.decoder.depthCalls?.(plan.pool, states.get(plan.pool.poolId) as PoolState) ?? []
    }))
    .filter((plan) => plan.calls.length > 0)
  const depthResults = await multicall(
    context.rpc,
    context.chain.multicall,
    phase3.flatMap((plan) => plan.calls),
    block
  )
  offset = 0
  for (const plan of phase3) {
    const slice = depthResults.slice(offset, offset + plan.calls.length)
    offset += plan.calls.length
    plan.decoder.decodeDepth?.(plan.pool, states.get(plan.pool.poolId) as PoolState, slice)
  }
  return states
}

function balanceUnits(
  pool: PoolRecord,
  state: PoolState | undefined,
  token: string,
  tokens: Map<string, TokenInfo>
): number | null {
  if (!state) return null
  let index = pool.tokens.indexOf(token)
  if (index < 0) {
    // Curve metapool underlying coin: the base-pool LP balance in LP units, valued at the coin's price
    // (a lower bound, since virtual price >= 1).
    const meta = pool.meta as unknown as CurveMeta
    if (pool.kind !== 'curve' || !meta.underlying?.includes(token)) return null
    index = pool.tokens.length - 1
    const raw = state.balances[index]
    return raw === null || raw === undefined ? null : toUnits(raw, 18)
  }
  const raw = state.balances[index]
  const decimals = tokens.get(token)?.decimals
  if (raw === null || raw === undefined || decimals === null || decimals === undefined) return null
  return toUnits(raw, decimals)
}

/** Builds graph edges from close states and the day's bars. */
export function buildEdges(
  pools: Map<string, PoolRecord>,
  states: Map<string, PoolState>,
  prevHashes: Map<string, bigint>,
  bars: BarRow[],
  tokens: Map<string, TokenInfo>
): PairEdge[] {
  const edges = new Map<string, PairEdge>()
  const edgeFor = (pool: PoolRecord, a: string, b: string): PairEdge => {
    const [x, y] = a < b ? [a, b] : [b, a]
    const key = `${pool.poolId}|${x}|${y}`
    let edge = edges.get(key)
    if (!edge) {
      const state = states.get(pool.poolId)
      const hash = state ? fingerprintHash(state) : null
      edge = {
        poolId: pool.poolId,
        a: x,
        b: y,
        spot: null,
        vwap: null,
        volumeA: 0,
        volumeB: 0,
        trades: 0,
        balanceA: balanceUnits(pool, state, x, tokens),
        balanceB: balanceUnits(pool, state, y, tokens),
        stateChanged: hash !== null && prevHashes.has(pool.poolId) && prevHashes.get(pool.poolId) !== hash
      }
      edges.set(key, edge)
    }
    return edge
  }
  for (const [poolId, state] of states) {
    const pool = pools.get(poolId)
    if (!pool) continue
    for (const quote of state.spot) {
      if (!(quote.price > 0) || !Number.isFinite(quote.price) || quote.token === quote.quote) continue
      const edge = edgeFor(pool, quote.token, quote.quote)
      edge.spot = edge.a === quote.token ? quote.price : 1 / quote.price
    }
  }
  for (const bar of bars) {
    const pool = pools.get(bar.poolId)
    if (!pool || bar.tradeCount === 0) continue
    const edge = edgeFor(pool, bar.token, bar.quote)
    // Bars are stored token < quote, the same orientation as edges.
    edge.volumeA += bar.volumeToken
    edge.volumeB += bar.volumeQuote
    edge.trades += bar.tradeCount
  }
  for (const edge of edges.values()) if (edge.volumeA > 0 && edge.volumeB > 0) edge.vwap = edge.volumeB / edge.volumeA
  return [...edges.values()].filter((edge) => {
    const pool = pools.get(edge.poolId)
    return (
      !pool || !drainedCoins(pool, states.get(edge.poolId), tokens).some((coin) => coin === edge.a || coin === edge.b)
    )
  })
}

/** A stableswap coin below this share of the pool's balance (in token units) marks a drained pool. */
export const DRAINED_SHARE = 0.005

/**
 * Coins a Curve stableswap pool has almost run out of. Such a pool quotes an
 * extreme price for them (a depegged coin can buy millions of the drained one),
 * so their pairs are not price evidence. Crypto pools are skipped: their coins
 * are not meant to hold equal unit balances.
 */
export function drainedCoins(pool: PoolRecord, state: PoolState | undefined, tokens: Map<string, TokenInfo>): string[] {
  if (pool.kind !== 'curve' || !state || (pool.meta as unknown as CurveMeta).variant !== 'stable') return []
  const units = pool.tokens.map((token) => balanceUnits(pool, state, token, tokens))
  if (units.some((value) => value === null)) return []
  const total = (units as number[]).reduce((sum, value) => sum + value, 0)
  if (!(total > 0)) return []
  const drained = pool.tokens.filter((_, index) => (units[index] as number) / total < DRAINED_SHARE)
  const meta = pool.meta as unknown as CurveMeta
  // A drained base-pool LP coin also drains every underlying coin it stands for.
  if (meta.underlying && drained.includes(pool.tokens[pool.tokens.length - 1]))
    drained.push(...meta.underlying.slice(1))
  return drained
}

/**
 * Pool TVL estimate used for the outsized-trade filter and to keep a pool in
 * the next day's read set: n x the smallest leg valued at a confident price.
 * Valuing by the smallest leg keeps a pool of dust WETH and a mispriced token
 * from looking deep. Null when no leg has a confident price.
 */
export function poolDepthUsd(
  pool: PoolRecord,
  state: PoolState,
  tokens: Map<string, TokenInfo>,
  priced: Map<string, { price: number; confidence: number }>,
  minConfidence: number
): number | null {
  let smallest: number | null = null
  for (const token of pool.tokens) {
    const price = priced.get(token)
    const units = balanceUnits(pool, state, token, tokens)
    if (!price || price.confidence < minConfidence || units === null) continue
    const value = units * price.price
    smallest = smallest === null ? value : Math.min(smallest, value)
  }
  return smallest === null ? null : smallest * pool.tokens.length
}

/** 60-bit hash of the raw state (fits a signed bigint column). */
export function fingerprintHash(state: PoolState): bigint {
  return BigInt(`0x${createHash('sha1').update(state.fingerprint).digest('hex').slice(0, 15)}`)
}

/**
 * Processes one UTC day end to end: swaps -> filtered hourly bars, close-block
 * pool state, Chainlink anchors, USD graph, daily prices. Each output table is
 * replaced for the day, so a re-run is idempotent.
 */
export async function processDay(context: DayContext, day: string): Promise<DayStats> {
  const { rpc, store, chain } = context
  const log = context.log ?? console.log
  const pricing = context.pricing ?? DEFAULT_PRICING
  const decoders = decodersForChain(chain)
  const before = rpc.metrics.snapshot()
  const timings: Record<string, number> = {}
  const time = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    const started = Date.now()
    try {
      return await run()
    } finally {
      timings[label] = Date.now() - started
    }
  }

  const dayStart = dayStartOf(day)
  const closeTimestamp = dayStart + DAY - 1
  const prevDay = dayString(dayStart - DAY)
  const prevRow = await store.getDay(chain.chainId, prevDay)
  const { closeBlock, firstBlock } = await time('blocks', async () => {
    const hint = prevRow
      ? { block: Number(prevRow.closeBlock), timestamp: Number(prevRow.closeTimestamp) }
      : chain.firstServedBlock
        ? { block: chain.firstServedBlock, timestamp: await rpc.blockTimestamp(chain.firstServedBlock) }
        : undefined
    const close = await findBlockAtOrBefore(rpc, closeTimestamp, hint)
    const first = prevRow ? Number(prevRow.closeBlock) + 1 : (await findBlockAtOrBefore(rpc, dayStart - 1, hint)) + 1
    return { closeBlock: close, firstBlock: first }
  })

  const prevPrices = await store.dailyPrices(chain.chainId, prevDay)
  const prevStates = await store.poolDaySummaries(chain.chainId, prevDay)
  const prevTvl = new Map(
    prevStates.filter((row) => row.liquidityUsd).map((row) => [row.poolId, row.liquidityUsd as number])
  )
  const prevHashes = new Map(prevStates.map((row) => [row.poolId, row.stateHash]))
  const prevStats = (prevRow?.stats ?? {}) as Partial<DayStats>

  const ingest = await time('trades', () =>
    ingestTrades(context, decoders, firstBlock, closeBlock, dayStart, prevPrices, prevTvl, prevStats.logSpan ?? 500)
  )
  // Active set: traded today, tracked pools traded in the lookback window, watchlist pools,
  // and yesterday's pools above the floor.
  const activeIds = new Set([
    ...ingest.bars.map((bar) => bar.poolId),
    ...(await store.activePoolIds(chain.chainId, dayStart - (ACTIVE_POOL_LOOKBACK_DAYS - 1) * DAY, dayStart))
  ])
  for (const row of prevStates) if ((row.liquidityUsd ?? 0) >= pricing.liquidityFloorUsd) activeIds.add(row.poolId)
  const watchPools = await store.poolsWithTokens(chain.chainId, context.watchlist)
  const pools = new Map<string, PoolRecord>()
  for (const pool of [...(await store.poolsById(chain.chainId, [...activeIds])), ...watchPools]) {
    if (pool.tokens.length < 2) continue
    if (pool.createdBlock !== null && pool.createdBlock > closeBlock) continue
    pools.set(pool.poolId, pool)
  }
  const poolTokens = new Set<string>()
  for (const pool of pools.values()) {
    for (const token of pool.tokens) poolTokens.add(token)
    for (const token of ((pool.meta as unknown as CurveMeta).underlying ?? []) as string[]) poolTokens.add(token)
  }
  const tokens = await time('tokens', () => ensureTokens(rpc, store, chain, poolTokens, closeBlock, context.tokenCache))
  const states = await time('states', () => readStates(context, decoders, [...pools.values()], closeBlock, tokens))

  const { anchors, rejected } = await time('anchors', () =>
    readAnchors(rpc, chain, closeBlock, closeTimestamp, context.mainnet)
  )
  const edges = buildEdges(pools, states, prevHashes, ingest.bars, tokens)
  const priced = priceGraph(anchors, edges, pricing)

  // A pool is stored from the first day it holds the floor; junk pools never are.
  const epoch = epochDay(day)
  const tracked = new Set<string>()
  const newlyTracked: string[] = []
  const stateRows: PoolDayRow[] = []
  for (const [poolId, state] of states) {
    const pool = pools.get(poolId) as PoolRecord
    const liquidityUsd = poolDepthUsd(pool, state, tokens, priced, pricing.minPropagationConfidence)
    const wasTracked = pool.trackedFromDay !== null && pool.trackedFromDay !== undefined && pool.trackedFromDay <= epoch
    if (!wasTracked && (liquidityUsd ?? 0) < pricing.liquidityFloorUsd) continue
    if (!wasTracked) newlyTracked.push(poolId)
    tracked.add(poolId)
    const stateHash = fingerprintHash(state)
    stateRows.push({
      poolId,
      block: closeBlock,
      balances: pool.tokens.map((token) => balanceUnits(pool, state, token, tokens) ?? 0),
      spot: state.spot,
      liquidityUsd,
      stateHash,
      changed: prevHashes.get(poolId) !== stateHash
    })
  }
  const trackedBars = ingest.bars.filter((bar) => tracked.has(bar.poolId))

  const volumeUsd = new Map<string, number>()
  for (const bar of ingest.bars) {
    const tokenPrice = priced.get(bar.token)?.price
    const quotePrice = priced.get(bar.quote)?.price
    const notional = tokenPrice ? bar.volumeToken * tokenPrice : quotePrice ? bar.volumeQuote * quotePrice : 0
    volumeUsd.set(bar.token, (volumeUsd.get(bar.token) ?? 0) + notional)
    volumeUsd.set(bar.quote, (volumeUsd.get(bar.quote) ?? 0) + notional)
  }

  const priceRows: DailyPriceRow[] = [...priced.values()].map((price) => ({
    token: price.token,
    price: price.price,
    confidence: price.confidence,
    liquidityUsd: price.liquidityUsd || null,
    volumeUsd: volumeUsd.get(price.token) ?? 0,
    method: price.method,
    hops: price.hops,
    sourcePools: price.sourcePools.filter((pool) => !pool.startsWith('chainlink:')).slice(0, 8),
    dexPrice: price.dexPrice ?? null,
    candidates: price.candidates,
    keptCandidates: price.keptCandidates,
    factors: price.factors ? factorsArray(price.factors) : null
  }))
  await time('writeState', async () => {
    await store.markTracked(chain.chainId, newlyTracked, day)
    await store.replaceBars(chain.chainId, dayStart, trackedBars)
    await store.replacePoolDays(chain.chainId, day, stateRows)
    await store.replaceDailyPrices(chain.chainId, day, priceRows)
  })

  const stats: DayStats = {
    closeBlock,
    firstBlock,
    logs: ingest.logs,
    trades: ingest.trades,
    keptTrades: ingest.kept,
    dropped: ingest.dropped,
    activePools: pools.size,
    statesRead: states.size,
    trackedPools: tracked.size,
    newlyTracked: newlyTracked.length,
    storedBars: trackedBars.length,
    anchors: anchors.length,
    rejectedAnchors: rejected,
    pricedTokens: priceRows.length,
    confidentTokens: priceRows.filter((row) => row.confidence >= 0.5).length,
    rpc: rpc.metrics.since(before),
    ms: timings,
    logSpan: ingest.span
  }
  await store.upsertDay({
    chainId: chain.chainId,
    day,
    closeBlock,
    closeTimestamp,
    firstBlock,
    stats,
    completedAt: new Date().toISOString()
  })
  await store.setCheckpoint(chain.chainId, 'day', dayStart)
  log(
    `${day}: blocks ${firstBlock}-${closeBlock}, ${ingest.logs} logs, ${ingest.kept}/${ingest.trades} trades kept, ` +
      `${states.size}/${pools.size} pool states, ${priceRows.length} tokens priced (${stats.confidentTokens} >= 0.5), ` +
      `${stats.rpc.total} RPC calls, ${Object.values(timings).reduce((a, b) => a + b, 0) / 1000}s`
  )
  return stats
}
