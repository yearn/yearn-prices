import 'dotenv/config'
import { readFileSync } from 'node:fs'
import { createPool } from '../db'
import { INDEXER_CHAINS, indexerChain } from './config'
import { IndexerStore } from './db/store'
import type { PoolRecord, TokenInfo } from './dex/types'
import { type DayStats, dayStartOf, dayString, processDay } from './ingest/day'
import { discoverPools } from './ingest/discover'
import { createIndexerRpc, indexerRpcSource } from './rpc/client'

const LOCAL_DB = 'postgres://postgres:postgres@db.localtest.me:54329/price_service'
const LOCAL_HOSTS = new Set(['db.localtest.me', 'localhost', '127.0.0.1'])

const USAGE = `Usage: bun run indexer <command> [options]

Commands:
  discover                 Discover pools from every configured factory/registry up to the head block
  run --from D --to D      Process UTC days D..D (inclusive, YYYY-MM-DD) in order; skips completed days
  validate ...             Build the validation report (see src/indexer/validate/report.ts)
  report [--chains 1,250] [--queue file] [--sample-every 7] [--top 30]
                           Final backfill report data (see src/indexer/validate/backfill-report.ts)
  status                   Pool counts, processed days and table sizes
  chains                   Print every configured chain and source (address, first block, citation) as markdown

Options:
  --chain <id>             Chain id (default 1)
  --watchlist <file>       JSON with { assets: [{ token }] } or { targets: [{ token }] }: pools holding these
                           tokens get a close-state read every day
  --force                  Re-process days that are already complete
  --no-discover            Skip the discovery catch-up before run
  --allow-shared-rpc       Allow a run longer than --max-shared-rpc-days (default 14) on the live Worker's
                           RPC_URL_<id>; set INDEXER_RPC_URL_<id> to give the indexer its own endpoint instead

The indexer writes only to the dex schema of INDEXER_DATABASE_URL (default: the local
docker-compose database). A non-local database is refused unless --allow-remote-db is given.
`

export function parseArgs(argv: string[]): { command: string; flags: Map<string, string | true> } {
  const [command = 'help', ...rest] = argv
  const flags = new Map<string, string | true>()
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (!arg.startsWith('--')) continue
    const [name, inline] = arg.slice(2).split('=', 2)
    if (inline !== undefined) flags.set(name, inline)
    else if (rest[index + 1] && !rest[index + 1].startsWith('--')) {
      flags.set(name, rest[index + 1])
      index += 1
    } else flags.set(name, true)
  }
  return { command, flags }
}

export function indexerDatabaseUrl(env: Record<string, string | undefined>, allowRemote: boolean): string {
  const url = env.INDEXER_DATABASE_URL ?? LOCAL_DB
  const host = new URL(url.replace(/^postgres(ql)?:/i, 'http:')).hostname
  if (!LOCAL_HOSTS.has(host) && !allowRemote) {
    throw new Error('INDEXER_DATABASE_URL is not a local database; pass --allow-remote-db to use it deliberately')
  }
  return url
}

export function loadWatchlist(path: string | undefined): string[] {
  if (!path) return []
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
    assets?: Array<{ token: string }>
    targets?: Array<{ token: string }>
  }
  return [...new Set([...(parsed.assets ?? []), ...(parsed.targets ?? [])].map((item) => item.token.toLowerCase()))]
}

/** Markdown table of every configured source, generated from the config so docs cannot drift. */
export function chainsMarkdown(): string {
  const lines = ['| Chain | Source | Family | Address | First block | Citation |', '|---:|---|---|---|---:|---|']
  for (const chain of Object.values(INDEXER_CHAINS)) {
    for (const source of chain.sources) {
      const family =
        source.kind === 'uniswap-v3' && source.v3State === 'globalState' ? 'uniswap-v3 (Algebra)' : source.kind
      lines.push(
        `| ${chain.chainId} | ${source.id} | ${family} | \`${source.address}\` | ${source.fromBlock} | ${source.citation ?? 'see docs/indexer/README.md'} |`
      )
    }
  }
  return lines.join('\n')
}

function daysBetween(from: string, to: string): string[] {
  const days: string[] = []
  for (let start = dayStartOf(from); start <= dayStartOf(to); start += 86_400) days.push(dayString(start))
  return days
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2))
  if (command === 'help' || flags.has('help')) {
    console.log(USAGE)
    return
  }
  if (command === 'chains') {
    console.log(chainsMarkdown())
    return
  }
  const chainId = Number(flags.get('chain') ?? 1)
  const chain = indexerChain(chainId)
  const pool = createPool(indexerDatabaseUrl(process.env, flags.has('allow-remote-db')))
  const store = new IndexerStore(pool)
  try {
    if (command === 'validate') {
      const { runValidation } = await import('./validate/report')
      await runValidation(store, chainId, flags)
      return
    }
    if (command === 'report') {
      const { runBackfillReport } = await import('./validate/backfill-report')
      await runBackfillReport(store, flags)
      return
    }
    if (command === 'status') {
      console.log(JSON.stringify({ pools: await store.poolCounts(chainId), tables: await store.tableSizes() }, null, 2))
      return
    }
    const rpc = createIndexerRpc(chainId)
    const started = Date.now()
    if (command === 'discover') {
      await discoverPools(rpc, store, chain, await rpc.blockNumber())
    } else if (command === 'run') {
      const from = flags.get('from')
      const to = flags.get('to')
      if (typeof from !== 'string' || typeof to !== 'string') throw new Error('run needs --from and --to (YYYY-MM-DD)')
      if (!flags.has('no-discover')) await discoverPools(rpc, store, chain, await rpc.blockNumber())
      // The shared RPC_URL_<id> is the live Worker's endpoint: keep runs on it small unless told otherwise.
      const sharedLimit = Number(flags.get('max-shared-rpc-days') ?? 14)
      const runDays = daysBetween(from, to).length
      if (indexerRpcSource(chainId).shared && runDays > sharedLimit && !flags.has('allow-shared-rpc')) {
        throw new Error(
          `run covers ${runDays} days on the shared RPC_URL_${chainId}; set INDEXER_RPC_URL_${chainId} or pass --allow-shared-rpc`
        )
      }
      const watchlist = loadWatchlist(flags.get('watchlist') as string | undefined)
      // Bridged anchors on other chains read mainnet Chainlink at the same close.
      const mainnet = chainId === 1 ? undefined : createIndexerRpc(1)
      const poolCache = new Map<string, PoolRecord | null>()
      const tokenCache = new Map<string, TokenInfo>()
      const totals: DayStats[] = []
      for (const day of daysBetween(from, to)) {
        const existing = await store.getDay(chainId, day)
        if (existing?.completedAt && !flags.has('force')) {
          console.log(`${day}: already complete, skipping`)
          continue
        }
        totals.push(await processDay({ rpc, store, chain, watchlist, poolCache, tokenCache, mainnet }, day))
      }
      console.log(`processed ${totals.length} days`)
    } else {
      console.log(USAGE)
      process.exitCode = 1
      return
    }
    console.log(`RPC: ${JSON.stringify(rpc.metrics.snapshot())}; wall ${((Date.now() - started) / 1000).toFixed(1)}s`)
  } finally {
    await pool.end()
  }
}

if (import.meta.main) {
  main().catch((error) => {
    // viem errors embed the request URL, and RPC URLs carry API keys.
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.error(text.replace(/https?:\/\/[^\s"']+/g, '<url>'))
    process.exit(1)
  })
}
