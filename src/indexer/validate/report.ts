import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createOfflineDefiLlamaClient } from '../../../scripts/lib/offline-provider'
import { buildDefiLlamaPayloads } from '../../sources/defillama/batch'
import { matchPricesToRequests } from '../../sources/defillama/match'
import type { DefiLlamaBatchResponse } from '../../types'
import { CHAIN_ID_TO_NAME } from '../../utils/chains'
import type { IndexerStore } from '../db/store'
import { dayStartOf, dayString } from '../ingest/day'
import { median } from '../pricing/quality'

/** Reference majors for the error distribution (chain 1). */
export const MAJORS: Record<string, string> = {
  WETH: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  WBTC: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
  USDC: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  USDT: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  DAI: '0x6b175474e89094c44da98b954eedeac495271d0f',
  CRV: '0xd533a949740bb3306d119cc777fa900ba034cd52',
  YFI: '0x0bc529c00c6401aef6d220be8c6ea1667f6ad93e',
  CVX: '0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b',
  LINK: '0x514910771af9ca656af840dff83e8264ecf986ca',
  UNI: '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984',
  AAVE: '0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9',
  MKR: '0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2',
  LDO: '0x5a98fcbea516cf06857215779fd812ca3bef1b32',
  stETH: '0xae7ab96520de3a18e5e111b5eaab095312d7fe84',
  FRAX: '0x853d955acef822db058eb8505911ed77f175b99e',
  BAL: '0xba100000625a3754423978a60c9317c58a424e3d',
  SNX: '0xc011a73ee8576fb46f5e1c5751ca3b9fe0af2a6f',
  FXS: '0x3432b6a60d23ca0dfca7761b7ab56459d9c964d0'
}

const CONFIDENCE_BUCKETS: Array<[string, number, number]> = [
  ['>= 0.8', 0.8, 1.01],
  ['0.5 - 0.8', 0.5, 0.8],
  ['0.3 - 0.5', 0.3, 0.5],
  ['< 0.3', 0, 0.3]
]

interface Observation {
  price: number
  observedAt: number
  endpoint: string
}

export type LlamaCache = Record<string, Observation | null>

/**
 * Fetches DeFiLlama closes for token/day pairs through /batchHistorical with
 * the repository batch builder and matcher. Results (including confirmed
 * misses from well-formed responses) are cached on disk; failed batches stay
 * absent so a re-run retries them.
 */
export async function fetchDefiLlamaCloses(
  chainId: number,
  requests: Array<{ token: string; timestamp: number }>,
  cachePath: string
): Promise<{ cache: LlamaCache; failedBatches: number; requests: number }> {
  const chain = CHAIN_ID_TO_NAME[chainId as keyof typeof CHAIN_ID_TO_NAME]
  const cache: LlamaCache = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {}
  const result = await fetchDefiLlamaBatches(
    requests.map((request) => ({ coin: `${chain}:${request.token}`, timestamp: request.timestamp })),
    cache,
    (coin, timestamp) => `${coin.slice(coin.indexOf(':') + 1)}:${timestamp}`,
    cachePath
  )
  return { cache, ...result }
}

/**
 * The same batched fetch keyed by full DeFiLlama coin ids (`coingecko:<id>`,
 * `<chain>:<token>`). Cache keys are `<coin>:<timestamp>`.
 */
export async function fetchDefiLlamaCoins(
  requests: Array<{ coin: string; timestamp: number }>,
  cachePath: string
): Promise<{ cache: LlamaCache; failedBatches: number; requests: number }> {
  const cache: LlamaCache = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {}
  const result = await fetchDefiLlamaBatches(requests, cache, (coin, timestamp) => `${coin}:${timestamp}`, cachePath)
  return { cache, ...result }
}

async function fetchDefiLlamaBatches(
  requests: Array<{ coin: string; timestamp: number }>,
  cache: LlamaCache,
  keyOf: (coin: string, timestamp: number) => string,
  cachePath: string
): Promise<{ failedBatches: number; requests: number }> {
  const grouped: Record<string, number[]> = {}
  for (const request of requests) {
    if (keyOf(request.coin, request.timestamp) in cache) continue
    grouped[request.coin] ??= []
    if (!grouped[request.coin].includes(request.timestamp)) grouped[request.coin].push(request.timestamp)
  }
  const payloads = buildDefiLlamaPayloads(grouped, Math.floor(Date.now() / 1000), false)
  const client = createOfflineDefiLlamaClient(1)
  let failedBatches = 0
  for (const payload of payloads) {
    let response: DefiLlamaBatchResponse
    try {
      response = await client.getBatchHistorical(payload)
    } catch {
      failedBatches += 1
      continue
    }
    for (const [coin, timestamps] of Object.entries(payload)) {
      const matched = matchPricesToRequests(timestamps, response.coins[coin]?.prices ?? [])
      for (const timestamp of timestamps) {
        const sample = matched.get(timestamp)
        cache[keyOf(coin, timestamp)] = sample
          ? { price: sample.price, observedAt: sample.timestamp, endpoint: '/batchHistorical' }
          : null
      }
    }
    writeFileSync(cachePath, JSON.stringify(cache))
  }
  return { failedBatches, requests: payloads.length }
}

export function errorStats(errors: number[]): {
  n: number
  median: number | null
  p90: number | null
  max: number | null
  within1: number
  within5: number
} {
  const abs = errors.map(Math.abs).sort((a, b) => a - b)
  const quantile = (q: number) => (abs.length ? abs[Math.min(abs.length - 1, Math.floor(q * abs.length))] : null)
  return {
    n: abs.length,
    median: median(abs),
    p90: quantile(0.9),
    max: abs.length ? abs[abs.length - 1] : null,
    within1: abs.filter((value) => value <= 0.01).length,
    within5: abs.filter((value) => value <= 0.05).length
  }
}

export const pct = (value: number | null | undefined, digits = 2) =>
  value === null || value === undefined ? 'n/a' : `${(value * 100).toFixed(digits)}%`
export const usd = (value: number | null | undefined) =>
  value === null || value === undefined
    ? 'n/a'
    : value >= 1e6
      ? `$${(value / 1e6).toFixed(1)}M`
      : value >= 1e3
        ? `$${(value / 1e3).toFixed(0)}k`
        : `$${value.toFixed(0)}`

interface TargetFile {
  snapshotAt: string
  assets: Array<{ symbol: string; chainId: number; token: string; snapshotDates: number }>
  targets: Array<{ chainId: number; token: string; eodTimestamp: number; origin: string }>
}

export async function runValidation(
  store: IndexerStore,
  chainId: number,
  flags: Map<string, string | true>
): Promise<void> {
  const from = flags.get('from') as string
  const to = flags.get('to') as string
  if (!from || !to) throw new Error('validate needs --from and --to (inclusive days)')
  const toExclusive = dayString(dayStartOf(to) + 86_400)
  const out = (flags.get('out') as string) ?? `docs/indexer/validation-${from}_${to}.json`
  const cachePath = (flags.get('llama-cache') as string) ?? '.scratch/defillama-cache.json'
  const topN = Number(flags.get('top') ?? 150)

  const days = (await store.days(chainId, from, toExclusive)).filter((row) => row.completedAt)
  const prices = await store.dailyPricesBetween(chainId, from, toExclusive)
  const byKey = new Map(prices.map((row) => [`${row.token}:${row.timestamp}`, row]))
  const dayTimestamps = days.map((row) => Number(row.closeTimestamp)).sort((a, b) => a - b)

  // 1. Majors and the deepest non-anchor tokens against DeFiLlama (and Chainlink for anchors).
  const liquidityByToken = new Map<string, number[]>()
  for (const row of prices) {
    if (row.method === 'chainlink' || row.method === 'bridged') continue
    const list = liquidityByToken.get(row.token) ?? []
    list.push(row.liquidityUsd ?? 0)
    liquidityByToken.set(row.token, list)
  }
  const topTokens = [...liquidityByToken.entries()]
    .map(([token, values]) => ({ token, liquidity: median(values) ?? 0, days: values.length }))
    .filter((entry) => entry.days >= Math.max(1, Math.floor(dayTimestamps.length / 2)))
    .sort((a, b) => b.liquidity - a.liquidity)
    .slice(0, topN)
    .map((entry) => entry.token)

  const targetFile = flags.get('targets')
    ? (JSON.parse(readFileSync(flags.get('targets') as string, 'utf8')) as TargetFile)
    : null
  const windowStart = dayStartOf(from)
  const windowEnd = dayStartOf(toExclusive)
  const targetsInWindow = (targetFile?.targets ?? []).filter(
    (target) => target.chainId === chainId && target.eodTimestamp >= windowStart && target.eodTimestamp < windowEnd
  )

  const llamaRequests: Array<{ token: string; timestamp: number }> = []
  // Majors: the fixed list on mainnet; elsewhere every anchor (native or bridged feed) the chain priced.
  const majorList: Array<[string, string]> =
    chainId === 1
      ? Object.entries(MAJORS)
      : [
          ...new Set(
            prices.filter((row) => row.method === 'chainlink' || row.method === 'bridged').map((row) => row.token)
          )
        ].map((token) => [token.slice(0, 10), token])
  if (chainId !== 1) {
    const symbols = await store.tokens(
      chainId,
      majorList.map(([, token]) => token)
    )
    for (const entry of majorList) entry[0] = symbols.get(entry[1])?.symbol ?? entry[0]
  }
  for (const token of new Set([...majorList.map(([, token]) => token), ...topTokens])) {
    for (const timestamp of dayTimestamps) llamaRequests.push({ token, timestamp })
  }
  for (const target of targetsInWindow) llamaRequests.push({ token: target.token, timestamp: target.eodTimestamp })
  const llama = await fetchDefiLlamaCloses(chainId, llamaRequests, cachePath)

  const majors = majorList.map(([symbol, token]) => {
    const vsLlama: number[] = []
    const vsChainlink: number[] = []
    let anchored = false
    let covered = 0
    for (const timestamp of dayTimestamps) {
      const row = byKey.get(`${token}:${timestamp}`)
      const reference = llama.cache[`${token}:${timestamp}`]
      if (!row) continue
      const isAnchor = row.method === 'chainlink' || row.method === 'bridged'
      anchored ||= isAnchor
      const dex = isAnchor ? row.dexPrice : row.price
      if (dex === null || dex === undefined) continue
      covered += 1
      if (reference) vsLlama.push(dex / reference.price - 1)
      if (isAnchor) vsChainlink.push(dex / row.price - 1)
    }
    return { symbol, token, anchored, covered, vsLlama: errorStats(vsLlama), vsChainlink: errorStats(vsChainlink) }
  })

  const broad: Record<string, number[]> = Object.fromEntries(CONFIDENCE_BUCKETS.map(([label]) => [label, []]))
  const worst: Array<{ token: string; day: string; error: number; confidence: number; liquidity: number | null }> = []
  const gross = new Map<
    string,
    { token: string; days: number; dexPrices: number[]; referencePrices: number[]; confidences: number[] }
  >()
  for (const token of topTokens) {
    for (const timestamp of dayTimestamps) {
      const row = byKey.get(`${token}:${timestamp}`)
      const reference = llama.cache[`${token}:${timestamp}`]
      if (!row || !reference) continue
      const error = row.price / reference.price - 1
      worst.push({ token, day: row.day, error, confidence: row.confidence, liquidity: row.liquidityUsd })
      // A >10x disagreement is listed separately: it is either a broken reference or a broken
      // price, and either way it would swamp the band statistics.
      if (Math.abs(Math.log10(row.price / reference.price)) > 1) {
        const entry = gross.get(token) ?? { token, days: 0, dexPrices: [], referencePrices: [], confidences: [] }
        entry.days += 1
        entry.dexPrices.push(row.price)
        entry.referencePrices.push(reference.price)
        entry.confidences.push(row.confidence)
        gross.set(token, entry)
        continue
      }
      const bucket = CONFIDENCE_BUCKETS.find(([, lo, hi]) => row.confidence >= lo && row.confidence < hi)
      if (bucket) broad[bucket[0]].push(error)
    }
  }
  worst.sort((a, b) => Math.abs(b.error) - Math.abs(a.error))

  // 2. Blocked assets and their open targets.
  const assets = (targetFile?.assets ?? []).filter((asset) => asset.chainId === chainId)
  const assetRows = assets.map((asset) => {
    const targets = targetsInWindow.filter((target) => target.token === asset.token)
    const priced = targets
      .map((target) => ({ target, row: byKey.get(`${target.token}:${target.eodTimestamp}`) }))
      .filter((entry) => entry.row)
    const dayRows = prices.filter((row) => row.token === asset.token)
    const errors = priced
      .map((entry) => {
        const reference = llama.cache[`${entry.target.token}:${entry.target.eodTimestamp}`]
        return reference && entry.row ? entry.row.price / reference.price - 1 : null
      })
      .filter((value): value is number => value !== null)
    return {
      symbol: asset.symbol,
      token: asset.token,
      targets: targets.length,
      priced: priced.length,
      confident: priced.filter((entry) => (entry.row?.confidence ?? 0) >= 0.5).length,
      medianConfidence: median(priced.map((entry) => entry.row?.confidence ?? 0)),
      medianLiquidity: median(priced.map((entry) => entry.row?.liquidityUsd ?? 0)),
      daysPricedInWindow: dayRows.length,
      medianHops: median(dayRows.map((row) => row.hops)),
      vsLlama: errorStats(errors),
      llamaAvailable: targets.filter((target) => llama.cache[`${target.token}:${target.eodTimestamp}`]).length
    }
  })

  // 3. The whole open chain-1 repair queue inside the window.
  let queue: {
    rows: number
    priced: number
    byBucket: Record<string, number>
    tokens: number
    pricedTokens: number
    tokensInAnyPool: number
    rowsInAnyPool: number
  } | null = null
  if (flags.get('queue')) {
    // Either the chain-1 export ([token, ts, outcome][]) or the all-chain snapshot ({ rows: [chain, token, ts, outcome][] }).
    const parsed = JSON.parse(readFileSync(flags.get('queue') as string, 'utf8')) as
      | Array<[string, number, string | null]>
      | { rows: Array<[number, string, number, string | null]> }
    const allRows: Array<[string, number, string | null]> = Array.isArray(parsed)
      ? chainId === 1
        ? parsed
        : []
      : parsed.rows.filter(([chain]) => chain === chainId).map(([, token, ts, outcome]) => [token, ts, outcome])
    const rows = allRows.filter(([, timestamp]) => timestamp >= windowStart && timestamp < windowEnd)
    const byBucket: Record<string, number> = Object.fromEntries(CONFIDENCE_BUCKETS.map(([label]) => [label, 0]))
    let priced = 0
    const pricedTokens = new Set<string>()
    for (const [token, timestamp] of rows) {
      const row = byKey.get(`${token}:${timestamp}`)
      if (!row) continue
      priced += 1
      pricedTokens.add(token)
      const bucket = CONFIDENCE_BUCKETS.find(([, lo, hi]) => row.confidence >= lo && row.confidence < hi)
      if (bucket) byBucket[bucket[0]] += 1
    }
    const queueTokens = [...new Set(rows.map(([token]) => token))]
    const pooled = await store.tokensInPools(chainId, queueTokens)
    queue = {
      rows: rows.length,
      priced,
      byBucket,
      tokens: queueTokens.length,
      pricedTokens: pricedTokens.size,
      tokensInAnyPool: queueTokens.filter((token) => pooled.has(token)).length,
      rowsInAnyPool: rows.filter(([token]) => pooled.has(token)).length
    }
  }

  // 4. Run cost.
  const rpcByMethod: Record<string, number> = {}
  let rpcTotal = 0
  let logs = 0
  let wallMs = 0
  let batched = 0
  for (const row of days) {
    const stats = row.stats as {
      rpc?: { calls: Record<string, number>; total: number; batchedCalls: number }
      logs?: number
      ms?: Record<string, number>
    }
    rpcTotal += stats.rpc?.total ?? 0
    batched += stats.rpc?.batchedCalls ?? 0
    logs += stats.logs ?? 0
    wallMs += Object.values(stats.ms ?? {}).reduce((sum, value) => sum + value, 0)
    for (const [method, n] of Object.entries(stats.rpc?.calls ?? {}))
      rpcByMethod[method] = (rpcByMethod[method] ?? 0) + n
  }
  const sizes = await store.tableSizes()
  const counts = await store.rowCounts(chainId, from, toExclusive)

  const report = {
    window: { from, to, days: days.length, chainId },
    generatedAt: new Date().toISOString(),
    targetsSnapshotAt: targetFile?.snapshotAt ?? null,
    defillama: { batchRequests: llama.requests, failedBatches: llama.failedBatches },
    majors,
    broad: {
      tokens: topTokens.length,
      byConfidence: Object.fromEntries(Object.entries(broad).map(([label, errors]) => [label, errorStats(errors)])),
      worst: worst.slice(0, 25),
      grossDisagreements: [...gross.values()].map((entry) => ({
        token: entry.token,
        days: entry.days,
        medianDexPrice: median(entry.dexPrices),
        medianReferencePrice: median(entry.referencePrices),
        medianConfidence: median(entry.confidences)
      }))
    },
    assets: assetRows,
    targets: {
      inWindow: targetsInWindow.length,
      priced: assetRows.reduce((sum, row) => sum + row.priced, 0),
      confident: assetRows.reduce((sum, row) => sum + row.confident, 0)
    },
    queue,
    cost: {
      rpcTotal,
      rpcByMethod,
      batchedCalls: batched,
      logs,
      wallMs,
      perDay: days.length ? rpcTotal / days.length : null,
      sizes,
      counts
    }
  }
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(out.replace(/\.json$/, '.md'), renderMarkdown(report))
  console.log(`wrote ${out} and ${out.replace(/\.json$/, '.md')}`)
}

type Report = {
  window: { from: string; to: string; days: number; chainId: number }
  targetsSnapshotAt: string | null
  defillama: { batchRequests: number; failedBatches: number }
  majors: Array<{
    symbol: string
    anchored: boolean
    covered: number
    vsLlama: ReturnType<typeof errorStats>
    vsChainlink: ReturnType<typeof errorStats>
  }>
  broad: {
    tokens: number
    grossDisagreements: Array<{
      token: string
      days: number
      medianDexPrice: number | null
      medianReferencePrice: number | null
      medianConfidence: number | null
    }>
    byConfidence: Record<string, ReturnType<typeof errorStats>>
    worst: Array<{ token: string; day: string; error: number; confidence: number; liquidity: number | null }>
  }
  assets: Array<{
    symbol: string
    token: string
    targets: number
    priced: number
    confident: number
    medianConfidence: number | null
    medianLiquidity: number | null
    daysPricedInWindow: number
    medianHops: number | null
    vsLlama: ReturnType<typeof errorStats>
    llamaAvailable: number
  }>
  targets: { inWindow: number; priced: number; confident: number }
  queue: {
    rows: number
    priced: number
    byBucket: Record<string, number>
    tokens: number
    pricedTokens: number
    tokensInAnyPool: number
    rowsInAnyPool: number
  } | null
  cost: {
    rpcTotal: number
    rpcByMethod: Record<string, number>
    batchedCalls: number
    logs: number
    wallMs: number
    perDay: number | null
    sizes: Record<string, number>
    counts: Record<string, number>
  }
}

function renderMarkdown(report: Report): string {
  const lines: string[] = []
  lines.push(
    `# DEX indexer validation: ${report.window.from} to ${report.window.to} (${report.window.days} days, chain ${report.window.chainId})`,
    ''
  )
  lines.push(
    'Generated by `bun run indexer validate`. Errors are DEX price / reference - 1; tables show absolute errors.',
    ''
  )
  lines.push('## Majors', '')
  lines.push('Anchors (Chainlink feeds) are compared on their DEX-only price (pools against other anchors).', '')
  lines.push('| Token | Anchor | Days | vs DeFiLlama median | p90 | max | vs Chainlink median | p90 |')
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|')
  for (const major of report.majors) {
    lines.push(
      `| ${major.symbol} | ${major.anchored ? 'yes' : 'no'} | ${major.covered} | ${pct(major.vsLlama.median)} | ${pct(major.vsLlama.p90)} | ${pct(major.vsLlama.max)} | ${major.anchored ? pct(major.vsChainlink.median) : '-'} | ${major.anchored ? pct(major.vsChainlink.p90) : '-'} |`
    )
  }
  lines.push('', `## Deepest ${report.broad.tokens} non-anchor tokens vs DeFiLlama, by confidence`, '')
  lines.push('| Confidence | Token-days | median | p90 | within 1% | within 5% |')
  lines.push('|---|---:|---:|---:|---:|---:|')
  for (const [label, stats] of Object.entries(report.broad.byConfidence)) {
    lines.push(
      `| ${label} | ${stats.n} | ${pct(stats.median)} | ${pct(stats.p90)} | ${stats.n ? pct(stats.within1 / stats.n, 0) : 'n/a'} | ${stats.n ? pct(stats.within5 / stats.n, 0) : 'n/a'} |`
    )
  }
  if (report.broad.grossDisagreements.length) {
    lines.push(
      '',
      'Token-days where the DEX price and DeFiLlama differ by more than 10x are excluded above and listed here:',
      '',
      '| Token | Days | Median DEX price | Median DeFiLlama price | Median confidence |',
      '|---|---:|---:|---:|---:|'
    )
    for (const entry of report.broad.grossDisagreements) {
      lines.push(
        `| \`${entry.token}\` | ${entry.days} | ${entry.medianDexPrice?.toPrecision(4)} | ${entry.medianReferencePrice?.toPrecision(4)} | ${entry.medianConfidence?.toFixed(2)} |`
      )
    }
  }
  lines.push('', '## Blocked assets (coverage snapshot) and their open targets in the window', '')
  lines.push(
    `Targets: open repair-queue/gap-inventory rows for the 51 assets, snapshotted ${report.targetsSnapshotAt ?? 'n/a'}.`,
    ''
  )
  lines.push(
    `In window: ${report.targets.inWindow} targets; priced ${report.targets.priced}; confidence >= 0.5: ${report.targets.confident}.`,
    ''
  )
  lines.push(
    '| Asset | Targets | Priced | Conf >= 0.5 | Median conf | Median liquidity | Days priced (window) | vs DeFiLlama median (n) |'
  )
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const asset of [...report.assets].sort(
    (a, b) => b.targets - a.targets || b.daysPricedInWindow - a.daysPricedInWindow
  )) {
    lines.push(
      `| ${asset.symbol} | ${asset.targets} | ${asset.priced} | ${asset.confident} | ${asset.medianConfidence?.toFixed(2) ?? 'n/a'} | ${usd(asset.medianLiquidity)} | ${asset.daysPricedInWindow} | ${asset.vsLlama.n ? `${pct(asset.vsLlama.median)} (${asset.vsLlama.n})` : 'n/a'} |`
    )
  }
  if (report.queue) {
    lines.push('', `## Open chain-${report.window.chainId} repair queue rows in the window`, '')
    lines.push(
      `${report.queue.rows} rows over ${report.queue.tokens} tokens; priced ${report.queue.priced} rows (${report.queue.pricedTokens} tokens).`,
      '',
      `${report.queue.tokensInAnyPool} of those tokens (${report.queue.rowsInAnyPool} rows) appear in any discovered pool; the rest (vault shares, LP tokens, wrappers) never trade on an indexed DEX and need the existing on-chain adapters.`,
      ''
    )
    lines.push('| Confidence | Rows |', '|---|---:|')
    for (const [label, n] of Object.entries(report.queue.byBucket)) lines.push(`| ${label} | ${n} |`)
  }
  lines.push('', '## Cost', '')
  lines.push(
    `- RPC requests: ${report.cost.rpcTotal} (${report.cost.perDay?.toFixed(0)} per day): ${JSON.stringify(report.cost.rpcByMethod)}`
  )
  lines.push(`- Calls packed into Multicall: ${report.cost.batchedCalls}; logs fetched: ${report.cost.logs}`)
  lines.push(`- Wall clock (sum of day stages): ${(report.cost.wallMs / 60_000).toFixed(1)} min`)
  lines.push(
    `- Rows: ${JSON.stringify(report.cost.counts)}; dex table sizes: ${JSON.stringify(Object.fromEntries(Object.entries(report.cost.sizes).map(([k, v]) => [k, `${(v / 1e6).toFixed(1)} MB`])))}`
  )
  lines.push(
    `- DeFiLlama: ${report.defillama.batchRequests} /batchHistorical requests, ${report.defillama.failedBatches} failed`
  )
  lines.push('')
  return lines.join('\n')
}
