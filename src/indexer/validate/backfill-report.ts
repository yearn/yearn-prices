import { readFileSync, writeFileSync } from 'node:fs'
import { getDefiLlamaCoinGeckoAlias, isDefiLlamaAliasValidAt } from '../../sources/defillama/aliases'
import { CHAIN_ID_TO_NAME } from '../../utils/chains'
import { INDEXER_CHAINS } from '../config'
import type { IndexerStore } from '../db/store'
import { errorStats, fetchDefiLlamaCloses, fetchDefiLlamaCoins, pct } from './report'

const DAY = 86_400

/** First-block dates (UTC) used to flag queue rows dated before their chain existed. */
const GENESIS: Record<number, string | null> = {
  1: '2015-07-30',
  10: '2021-11-11', // OP Mainnet regenesis
  8453: '2023-06-15',
  42161: '2021-05-28',
  137: '2020-05-30',
  250: '2019-12-27', // block 1 timestamp
  146: '2024-12-01', // block 1 timestamp
  100: '2018-10-08',
  80094: '2025-01-20',
  747474: null,
  4663: null
}

/** CoinGecko ids of each chain's wrapped native token, compared through DeFiLlama's coingecko: keys. */
const NATIVE_COINGECKO: Record<number, string> = {
  1: 'ethereum',
  10: 'ethereum',
  8453: 'ethereum',
  42161: 'ethereum',
  747474: 'ethereum',
  4663: 'ethereum',
  137: 'polygon-ecosystem-token',
  250: 'fantom',
  146: 'sonic-3',
  100: 'xdai',
  80094: 'berachain-bera'
}

const BANDS: Array<[string, number, number]> = [
  ['>= 0.8', 0.8, Number.POSITIVE_INFINITY],
  ['0.5 - 0.8', 0.5, 0.8],
  ['0.3 - 0.5', 0.3, 0.5],
  ['< 0.3', Number.NEGATIVE_INFINITY, 0.3]
]
const bandOf = (confidence: number) =>
  BANDS.find(([, low, high]) => confidence >= low && confidence < high)?.[0] ?? '< 0.3'
const dayString = (day: number) => new Date(day * DAY * 1000).toISOString().slice(0, 10)

type Errors = Record<string, number[]>
const emptyBands = (): Errors => Object.fromEntries(BANDS.map(([label]) => [label, []]))

interface QueueFile {
  rows: Array<[number, string, number, string | null]>
}
interface TargetFile {
  assets: Array<{ symbol: string; chainId: number; token: string }>
  targets: Array<{ chainId: number; token: string; eodTimestamp: number }>
}

/**
 * The final backfill report's numbers, per chain, from the local indexer DB:
 * coverage over time, sampled accuracy by confidence band against DeFiLlama
 * (contract keys), CoinGecko (coingecko: keys through DeFiLlama) and Chainlink
 * (anchors' DEX-only price against the feed), blocked-asset and open-queue
 * coverage at confidence >= 0.5, RPC cost and storage.
 */
export async function runBackfillReport(store: IndexerStore, flags: Map<string, string | true>): Promise<void> {
  const out = (flags.get('out') as string) ?? 'docs/indexer/report-data.json'
  // Per-chain caches: validation caches key by token address alone, which can collide across chains.
  const cacheDir = (flags.get('cache-dir') as string) ?? '.scratch'
  const cgCachePath = (flags.get('coin-cache') as string) ?? '.scratch/defillama-coin-cache.json'
  const sampleEvery = Number(flags.get('sample-every') ?? 7)
  const top = Number(flags.get('top') ?? 30)
  const queue = flags.get('queue')
    ? (JSON.parse(readFileSync(flags.get('queue') as string, 'utf8')) as QueueFile)
    : null
  const targets = JSON.parse(
    readFileSync((flags.get('targets') as string) ?? 'docs/indexer/blocked-asset-targets.json', 'utf8')
  ) as TargetFile
  const chains = flags.get('chains')
    ? String(flags.get('chains')).split(',').map(Number)
    : Object.keys(INDEXER_CHAINS).map(Number)
  const bytesPerRow = await store.bytesPerRow()

  const report: unknown[] = []
  for (const chainId of chains) {
    const days = await store.completedDays(chainId)
    if (!days.length) continue
    const daySet = new Set(days)
    const chainName = CHAIN_ID_TO_NAME[chainId as keyof typeof CHAIN_ID_TO_NAME]
    console.log(`chain ${chainId}: ${days.length} days`)

    // Coverage and cost over time.
    const monthly = await store.monthlyCoverage(chainId)

    // Sampled accuracy.
    const sampled = days.filter((_, index) => index % sampleEvery === sampleEvery - 1 || days.length <= sampleEvery)
    const llama = emptyBands()
    const gecko = emptyBands()
    const chainlink: number[] = []
    const bridged: number[] = []
    let gross = 0
    const rows: Array<{ day: number; row: Awaited<ReturnType<IndexerStore['sampleDay']>>[number] }> = []
    for (const day of sampled) for (const row of await store.sampleDay(chainId, day, top)) rows.push({ day, row })
    const timestampOf = (day: number) => (day + 1) * DAY - 1
    const llamaCache = (
      await fetchDefiLlamaCloses(
        chainId,
        rows.map(({ day, row }) => ({ token: row.token, timestamp: timestampOf(day) })),
        `${cacheDir}/report-llama-${chainId}.json`
      )
    ).cache
    const geckoCoin = (token: string, timestamp: number): string | null => {
      if (token === INDEXER_CHAINS[chainId]?.wrappedNative.toLowerCase() && NATIVE_COINGECKO[chainId])
        return `coingecko:${NATIVE_COINGECKO[chainId]}`
      const alias = chainName ? getDefiLlamaCoinGeckoAlias(chainName, token) : null
      return alias && isDefiLlamaAliasValidAt(alias, timestamp) ? alias.identifier : null
    }
    const coinRequests = rows
      .map(({ day, row }) => ({ coin: geckoCoin(row.token, timestampOf(day)), timestamp: timestampOf(day) }))
      .filter((request): request is { coin: string; timestamp: number } => request.coin !== null)
    const coinCache = (await fetchDefiLlamaCoins(coinRequests, cgCachePath)).cache
    for (const { day, row } of rows) {
      const timestamp = timestampOf(day)
      const anchor = row.method === 'chainlink' || row.method === 'bridged'
      const dex = anchor ? row.dexPrice : row.price
      if (anchor && row.dexPrice) (row.method === 'chainlink' ? chainlink : bridged).push(row.dexPrice / row.price - 1)
      if (!dex) continue
      const band = bandOf(row.confidence)
      const add = (target: Errors, reference: number | undefined) => {
        if (!reference) return
        const ratio = dex / reference
        if (ratio > 10 || ratio < 0.1) gross += 1
        else target[band].push(ratio - 1)
      }
      add(llama, llamaCache[`${row.token}:${timestamp}`]?.price)
      const coin = geckoCoin(row.token, timestamp)
      if (coin) add(gecko, coinCache[`${coin}:${timestamp}`]?.price)
    }

    // Blocked assets and the open queue at confidence >= 0.5.
    const chainTargets = targets.targets.filter((target) => target.chainId === chainId)
    const queueRows = (queue?.rows ?? []).filter(([chain]) => chain === chainId)
    const keys: Array<[string, number]> = []
    for (const target of chainTargets) keys.push([target.token, Math.floor(target.eodTimestamp / DAY)])
    for (const [, token, timestamp] of queueRows) keys.push([token, Math.floor(timestamp / DAY)])
    const closes = await store.closesAt(
      chainId,
      keys.filter(([, day]) => daySet.has(day))
    )
    const lookup = (token: string, timestamp: number) =>
      closes.get(`${token.toLowerCase()}:${Math.floor(timestamp / DAY)}`)
    const assetsConfident = new Set<string>()
    let targetsOnDays = 0
    let targetsPriced = 0
    let targetsConfident = 0
    for (const target of chainTargets) {
      if (!daySet.has(Math.floor(target.eodTimestamp / DAY))) continue
      targetsOnDays += 1
      const close = lookup(target.token, target.eodTimestamp)
      if (!close) continue
      targetsPriced += 1
      if (close.confidence >= 0.5) {
        targetsConfident += 1
        assetsConfident.add(target.token.toLowerCase())
      }
    }
    const genesis = GENESIS[chainId] ? Date.parse(`${GENESIS[chainId]}T00:00:00Z`) / 1000 : null
    let preGenesis = 0
    let queueOnDays = 0
    let queuePriced = 0
    let queueConfident = 0
    for (const [, token, timestamp] of queueRows) {
      if (genesis !== null && timestamp < genesis) preGenesis += 1
      if (!daySet.has(Math.floor(timestamp / DAY))) continue
      queueOnDays += 1
      const close = lookup(token, timestamp)
      if (!close) continue
      queuePriced += 1
      if (close.confidence >= 0.5) queueConfident += 1
    }

    // Cost and storage.
    const counts = await store.rowCounts(chainId, '1970-01-02', '2100-01-01')
    const directory = await store.chainDirectory(chainId)
    const storageBytes =
      counts.hourlyBars * (bytesPerRow.hourly_bars ?? 0) +
      counts.poolDays * (bytesPerRow.pool_days ?? 0) +
      counts.poolStates * (bytesPerRow.pool_states ?? 0) +
      counts.dailyPrices * (bytesPerRow.daily_prices ?? 0)
    const directoryBytes = directory.pools * (bytesPerRow.pools ?? 0) + directory.tokens * (bytesPerRow.tokens ?? 0)
    const rpc = monthly.reduce((sum, month) => sum + month.rpc, 0)
    const ms = monthly.reduce((sum, month) => sum + month.ms, 0)

    const stats = (errors: Errors) =>
      Object.fromEntries(Object.entries(errors).map(([band, list]) => [band, errorStats(list)]))
    report.push({
      chainId,
      chain: chainName,
      indexed: { days: days.length, from: dayString(days[0]), to: dayString(days[days.length - 1]) },
      coverage: monthly.map(({ month, days, priced, confident, rpc, ms, logs }) => ({
        month,
        days,
        pricedPerDay: Math.round(priced),
        confidentPerDay: Math.round(confident),
        rpc,
        wallMinutes: Math.round(ms / 60_000),
        logs
      })),
      accuracy: {
        sampledDays: sampled.length,
        tokenDays: rows.length,
        defillama: stats(llama),
        coingecko: stats(gecko),
        chainlinkAnchors: errorStats(chainlink),
        bridgedAnchors: errorStats(bridged),
        grossDisagreements: gross
      },
      blocked: {
        targets: chainTargets.length,
        onIndexedDays: targetsOnDays,
        priced: targetsPriced,
        confident: targetsConfident,
        assetsConfident: assetsConfident.size
      },
      queue: {
        rows: queueRows.length,
        preGenesis,
        onIndexedDays: queueOnDays,
        priced: queuePriced,
        confident: queueConfident
      },
      cost: {
        rpc,
        rpcPerDay: Math.round(rpc / days.length),
        wallHours: ms / 3_600_000,
        wallSecondsPerDay: ms / 1000 / days.length
      },
      storage: {
        rows: counts,
        bytes: storageBytes,
        perMonthBytes: (storageBytes / days.length) * 30,
        directoryBytes,
        ...directory
      }
    })
  }
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`wrote ${out}`)
  for (const entry of report as Array<{
    chainId: number
    accuracy: { defillama: Record<string, { n: number; median: number | null }> }
  }>) {
    console.log(
      entry.chainId,
      Object.entries(entry.accuracy.defillama)
        .map(([band, value]) => `${band}: n=${value.n} med=${pct(value.median)}`)
        .join(' | ')
    )
  }
}
