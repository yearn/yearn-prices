import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { config } from 'dotenv'
import { sql } from 'drizzle-orm'
import { parseManifest } from '../src/backfill/manifest'
import { createPool } from '../src/db'
import { executeSql } from '../src/db/orm'
import {
  claimRepairQueue,
  enqueueRepairTargets,
  type RepairLease,
  type RepairQueueDb,
  type RepairTarget,
  releaseRepairLease,
  settleRepairFailure,
  settleRepairSuccess
} from '../src/db/repair-queue'
import { indexerDatabaseUrl } from '../src/indexer/cli'
import { INDEXER_CHAINS } from '../src/indexer/config'
import { createDexIndexerHistoricalSource } from '../src/sources/dex-indexer'
import type { HistoricalPriceSource } from '../src/sources/types'
import {
  createGraphBackfillRun,
  type GraphBackfillRun,
  type GraphBackfillSummary,
  runGraphBackfill,
  storedTargetsOf
} from './lib/graph-backfill'
import { discoverRepairTargets, finalizedRepairKeys } from './lib/historical-repair'
import { fetchYearnVaults } from './lib/kong-vaults'
import { offlineProvider } from './lib/offline-provider'
import { repairGraphBatches } from './lib/repair-batches'

config({ quiet: true })

type TargetOutcomeRecord = {
  type?: string
  status?: string
  reason?: string | null
  target?: { chainId?: number; token?: string; eodTimestamp?: number }
}

export interface RepairWorkerMetrics {
  completed: number
  missing: number
  unresolved: number
  invalid: number
  errors: number
  deferred: number
}

function key(target: { chainId: number; token: string; timestamp: number }): string {
  return `${target.chainId}:${target.token.toLowerCase()}:${target.timestamp}`
}

export function classifyRepairFailure(record: TargetOutcomeRecord | undefined): 'missing' | 'retryable' | 'invalid' {
  if (record?.type !== 'target-outcome') return 'retryable'
  if (record.status === 'rejected' || record.status === 'rejected_implausible' || record.reason === 'invalid')
    return 'invalid'
  const reason = record.reason
  const value = (reason ?? '').toLowerCase()
  if (
    /cycle|max.?depth|budget|retryable|timeout|unavailable|provider|network|rate.?limit|malformed|transport|rpc/.test(
      value
    )
  )
    return 'retryable'
  if (/unsupported|not.?found|no price|no historical price/.test(value)) return 'missing'
  return 'retryable'
}

/** Graph cutoffs are expected coverage outcomes, not worker failures. */
export function isExpectedUnresolved(record: TargetOutcomeRecord | undefined): boolean {
  if (record?.type !== 'target-outcome' || record.status !== 'unresolved') return false
  return /^(cycle|max-depth|budget|unsupported)$/.test((record.reason ?? '').toLowerCase())
}

function readOutcomes(path: string): Map<string, TargetOutcomeRecord> {
  const outcomes = new Map<string, TargetOutcomeRecord>()
  if (!existsSync(path)) return outcomes
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const record = JSON.parse(line) as TargetOutcomeRecord
      const target = record.target
      if (record.type === 'target-outcome' && target?.chainId && target.token && target.eodTimestamp) {
        outcomes.set(key({ chainId: target.chainId, token: target.token, timestamp: target.eodTimestamp }), record)
      }
    } catch {
      // Evidence files are diagnostic; a malformed line must not make us settle a claim as successful.
    }
  }
  return outcomes
}

async function reconcile(db: RepairQueueDb, write: boolean, recentDays: number) {
  // Retired and hidden vaults stay in scope: holders' portfolio charts still read
  // their vault and underlying history.
  const vaults = await fetchYearnVaults()
  const roots = vaults.flatMap((vault) => [
    { chainId: vault.chainId, token: vault.vaultToken, timestamp: 1 },
    { chainId: vault.chainId, token: vault.underlyingToken, timestamp: 1 }
  ])
  const historyRoots = vaults.flatMap((vault) =>
    vault.inceptTime == null
      ? []
      : [
          { chainId: vault.chainId, token: vault.vaultToken, since: vault.inceptTime },
          { chainId: vault.chainId, token: vault.underlyingToken, since: vault.inceptTime }
        ]
  )
  const found = await discoverRepairTargets(db, roots, recentDays, historyRoots)
  const enqueued = write ? await enqueueRepairTargets(db, found.targets) : 0
  return {
    discovered: found.targets.length,
    finalized: found.finalized,
    enqueued,
    provisionalSelected: found.provisionalSelected,
    inventorySelected: found.inventorySelected,
    historySelected: found.historySelected,
    misalignedSkipped: found.misalignedSkipped,
    discoveryLimit: found.discoveryLimit
  }
}

export async function processClaims(
  db: RepairQueueDb,
  claims: RepairLease[],
  options: {
    write: boolean
    deadline: number
    concurrency: number
    providerRps: number
    evidenceDir: string
    signal: AbortSignal
    provider?: ReturnType<typeof offlineProvider>
    graphRun?: GraphBackfillRun
    graphBatchSize?: number
    extraSources?: HistoricalPriceSource[]
  }
): Promise<RepairWorkerMetrics> {
  const metrics: RepairWorkerMetrics = { completed: 0, missing: 0, unresolved: 0, invalid: 0, errors: 0, deferred: 0 }
  // A 429 is recorded on the queue and retried later. The shared limiter still
  // honors Retry-After, but this worker does not sleep past its lease/budget.
  const provider =
    options.provider ??
    offlineProvider(options.providerRps, {
      retryRateLimits: false,
      timeoutMs: 5_000,
      signal: options.signal
    })
  const groupSize = options.graphBatchSize ?? 50
  if (!Number.isInteger(groupSize) || groupSize < 1 || groupSize > 100) throw new Error('Invalid graph batch size')
  const groups: RepairLease[][] = []
  for (let offset = 0; offset < claims.length; offset += groupSize)
    groups.push(claims.slice(offset, offset + groupSize))
  let evidenceIndex = 0
  while (groups.length > 0) {
    const group = groups.shift()!
    if (options.signal.aborted || Date.now() >= options.deadline) {
      for (const claim of [group, ...groups].flat()) {
        await releaseRepairLease(db, claim)
        metrics.deferred += 1
      }
      break
    }
    const evidence = join(options.evidenceDir, `${Date.now()}-${evidenceIndex++}.jsonl`)
    const manifest = parseManifest(
      JSON.stringify({
        version: 1,
        targets: group.map((claim) => ({ chainId: claim.chainId, token: claim.token, eodTimestamp: claim.timestamp }))
      })
    )
    let outcomes = new Map<string, TargetOutcomeRecord>()
    let graphError: unknown = null
    try {
      await runGraphBackfill({
        pool: db as ReturnType<typeof createPool>,
        manifest,
        out: evidence,
        write: options.write,
        concurrency: options.concurrency,
        providerRps: options.providerRps,
        provider,
        run: options.graphRun,
        finalizedOnly: true,
        signal: options.signal,
        extraSources: options.extraSources
      })
      outcomes = readOutcomes(evidence)
      // Publish only target identities and bounded outcome categories. Full replay
      // diagnostics remain local because driver errors can contain endpoint details.
      for (const record of outcomes.values()) {
        appendFileSync(
          join(options.evidenceDir, 'outcomes.jsonl'),
          `${JSON.stringify({
            target: record.target,
            status: /^(inserted|existing|unresolved|rejected|rejected_implausible|would-insert)$/.test(
              record.status ?? ''
            )
              ? record.status
              : 'unknown',
            reason: /^(cycle|max-depth|retryable|budget|unsupported|invalid)$/.test(record.reason ?? '')
              ? record.reason
              : null
          })}\n`
        )
      }
    } catch (error) {
      graphError = error
    }
    // One throw covers the whole group. Bisect to single-target groups so only
    // the target that fails is charged an attempt.
    if (graphError && group.length > 1 && !options.signal.aborted && Date.now() < options.deadline) {
      groups.unshift(...group.map((claim) => [claim]))
      continue
    }
    let finalized = new Set<string>()
    let finalizedError: unknown = null
    try {
      finalized = await finalizedRepairKeys(db, group)
    } catch (error) {
      finalizedError = error
    }
    if (finalizedError && (options.signal.aborted || Date.now() >= options.deadline)) metrics.errors += 1
    for (const claim of group) {
      if (!options.write) {
        await releaseRepairLease(db, claim)
        metrics.deferred += 1
        continue
      }
      if (finalized.has(key(claim))) {
        if (await settleRepairSuccess(db, claim)) metrics.completed += 1
        continue
      }
      // A runtime budget is a successful bounded stop. Claims that did not
      // already commit are released with their attempt/backoff untouched.
      // This check runs after the finalized read even when the graph returned
      // normally or cancellation happened during the confirmation query.
      if (options.signal.aborted || Date.now() >= options.deadline) {
        await releaseRepairLease(db, claim)
        metrics.deferred += 1
        continue
      }
      if (finalizedError) {
        const reason = finalizedError instanceof Error ? finalizedError.message : String(finalizedError)
        if (await settleRepairFailure(db, claim, 'retryable', reason)) metrics.errors += 1
        continue
      }
      if (graphError) {
        const reason = graphError instanceof Error ? graphError.message : String(graphError)
        if (await settleRepairFailure(db, claim, 'retryable', reason)) metrics.errors += 1
        continue
      }
      const record = outcomes.get(key(claim))
      const outcome = classifyRepairFailure(record)
      if (
        await settleRepairFailure(
          db,
          claim,
          outcome,
          record?.reason ?? 'No finalized observation; retry classification'
        )
      ) {
        if (outcome === 'missing') metrics.missing += 1
        else if (outcome === 'invalid') metrics.invalid += 1
        else if (isExpectedUnresolved(record)) metrics.unresolved += 1
        else metrics.errors += 1
      }
    }
  }
  return metrics
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      reconcile: { type: 'boolean', default: false },
      write: { type: 'boolean', default: false },
      limit: { type: 'string', default: '100' },
      'recent-days': { type: 'string', default: '7' },
      'recent-only': { type: 'boolean', default: false },
      reprice: { type: 'boolean', default: false },
      'budget-seconds': { type: 'string', default: '600' },
      'lease-seconds': { type: 'string', default: '1800' },
      concurrency: { type: 'string', default: '2' },
      'provider-rps': { type: 'string', default: '1' },
      'graph-batch-size': { type: 'string', default: '50' },
      owner: { type: 'string', default: `historical-repair-${process.pid}` },
      out: { type: 'string' },
      manifest: { type: 'string' },
      'dex-indexer': { type: 'boolean', default: false },
      'dex-indexer-min-confidence': { type: 'string', default: '0.5' }
    }
  })
  // Opt-in: the DEX indexer's daily closes (INDEXER_DATABASE_URL) as leg prices, recorded as source 'dex-indexer'.
  const dexIndexer = values['dex-indexer']
    ? createDexIndexerHistoricalSource(
        indexerDatabaseUrl(process.env, process.env.INDEXER_DATABASE_URL !== undefined),
        {
          chains: new Set(Object.keys(INDEXER_CHAINS).map(Number)),
          minConfidence: Number(values['dex-indexer-min-confidence'])
        }
      )
    : null
  const extraSources = dexIndexer ? [dexIndexer.source] : []

  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is required')
  const positiveInteger = (raw: string | undefined, label: string, maximum = Number.MAX_SAFE_INTEGER): number => {
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
      throw new Error(`${label} must be a positive safe integer`)
    return value
  }
  const limit = positiveInteger(values.limit, '--limit', 10_000)
  const recentDays = positiveInteger(values['recent-days'], '--recent-days', 365)
  const budgetSeconds = positiveInteger(values['budget-seconds'], '--budget-seconds', 86_400)
  const concurrency = positiveInteger(values.concurrency, '--concurrency', 32)
  const graphBatchSize = positiveInteger(values['graph-batch-size'], '--graph-batch-size', 100)
  const providerRps = positiveInteger(values['provider-rps'], '--provider-rps', 10)
  const leaseSeconds = positiveInteger(values['lease-seconds'], '--lease-seconds', 86_400)
  if (leaseSeconds < budgetSeconds + 300)
    throw new Error('--lease-seconds must exceed --budget-seconds by at least five minutes')
  if (values.manifest && values.reconcile) throw new Error('--manifest and --reconcile cannot be combined')
  if (values.manifest && values['recent-only']) throw new Error('--manifest defines its own day window')
  if (values.reprice && !values.manifest) throw new Error('--reprice requires --manifest')
  const manifest = values.manifest ? parseManifest(readFileSync(resolve(values.manifest))) : undefined
  const targets: RepairTarget[] | undefined = manifest
    ? manifest.targets.map((target) => ({
        chainId: target.chainId,
        token: target.token,
        timestamp: target.eodTimestamp
      }))
    : undefined
  const owner = values.owner!
  const outputDir = values.out ? resolve(values.out) : mkdtempSync(join(tmpdir(), 'historical-repair-'))
  mkdirSync(outputDir, { recursive: true })
  const pool = createPool(databaseUrl)
  const started = Date.now()
  let reported = false
  const report: Record<string, unknown> = {
    startedAt: new Date(started).toISOString(),
    mode: values.write ? 'write' : 'dry-run',
    reconcile: values.reconcile,
    reprice: values.reprice,
    recentOnly: values['recent-only'],
    recentDays,
    manifestTargets: targets?.length
  }
  const saveReport = () => writeFileSync(join(outputDir, 'summary.json'), JSON.stringify(report, null, 2))
  const controller = new AbortController()
  const budgetExhausted = new Promise<{ aborted: true }>((resolve) =>
    controller.signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true })
  )
  const deadlineTimer = setTimeout(
    () => controller.abort(new Error('Historical repair runtime budget exhausted')),
    budgetSeconds * 1000
  )
  // RPC/database drivers may not abort an already-running call. Stop the process
  // before its leases expire rather than let a timed-out worker overlap a reclaim.
  // Unsettled claims remain durable and recover through lease expiry.
  const hardStopTimer = setTimeout(
    () => {
      report.budgetExhausted = true
      report.forcedStop = true
      report.recovery = 'lease-expiry'
      saveReport()
      console.error(
        JSON.stringify({ message: 'repair-hard-deadline', durationMs: Date.now() - started, recovery: 'lease-expiry' })
      )
      process.exit(reported ? 0 : 2)
    },
    (budgetSeconds + 30) * 1000
  )
  try {
    if (values.reconcile) {
      report.reconcileResult = await Promise.race([reconcile(pool, values.write ?? false, recentDays), budgetExhausted])
    }
    const dueBefore = Number(
      (
        await executeSql<{ count: string }>(
          pool,
          sql`SELECT count(*)::text AS count FROM historical_price_repair_queue WHERE completed_at IS NULL AND next_attempt_at <= now() AND (lease_expires_at IS NULL OR lease_expires_at <= now())`
        )
      ).rows[0]?.count ?? 0
    )
    report.dueBefore = dueBefore
    if (values.reprice && manifest) {
      // Re-price exact targets that may already have finalized rows. This bypasses
      // the queue: finalized targets are never queued. Stored `derived` rows of the
      // manifest targets are ignored as graph inputs and, with --write, archived to
      // quarantined_token_prices and replaced in the same transaction.
      const workDeadline = started + budgetSeconds * 1000 - Math.min(60_000, budgetSeconds * 100)
      const provider = offlineProvider(providerRps, {
        retryRateLimits: false,
        timeoutMs: 5_000,
        signal: controller.signal
      })
      const graphRun = createGraphBackfillRun(pool, true, storedTargetsOf(manifest.targets))
      const totals: GraphBackfillSummary = {
        inserted: 0,
        wouldInsert: 0,
        skippedConcurrentExisting: 0,
        unresolved: 0,
        rejectedImplausible: 0
      }
      report.repriceResult = totals
      report.claimed = 0
      let visited = 0
      let longestBatchMs = 0
      for (const [index, batch] of repairGraphBatches(targets!, graphBatchSize).entries()) {
        if (controller.signal.aborted || Date.now() + longestBatchMs >= workDeadline) {
          report.stoppedForBudget = true
          break
        }
        const batchStarted = Date.now()
        const summary = await runGraphBackfill({
          pool,
          manifest: parseManifest(
            JSON.stringify({
              version: 1,
              targets: batch.map((target) => ({
                chainId: target.chainId,
                token: target.token,
                eodTimestamp: target.timestamp
              }))
            })
          ),
          out: join(outputDir, `reprice-${index}.jsonl`),
          write: values.write ?? false,
          concurrency,
          providerRps,
          provider,
          run: graphRun,
          finalizedOnly: true,
          replaceDerived: true,
          signal: controller.signal,
          extraSources
        })
        for (const field of Object.keys(totals) as Array<keyof GraphBackfillSummary>) totals[field] += summary[field]
        visited += batch.length
        longestBatchMs = Math.max(longestBatchMs, Date.now() - batchStarted)
        report.visitedTargets = visited
        report.longestBatchMs = longestBatchMs
        saveReport()
        console.info(JSON.stringify({ stage: 'reprice-progress', visited, of: targets!.length, ...totals }))
      }
      report.unvisitedTargets = targets!.length - visited
    } else if (values.write && !values.reconcile) {
      // Stop taking new graph work before the abort deadline, allowing the active
      // group and its queue updates to finish without leasing a whole backlog.
      const workDeadline = started + budgetSeconds * 1000 - Math.min(60_000, budgetSeconds * 100)
      const provider = offlineProvider(providerRps, {
        retryRateLimits: false,
        timeoutMs: 5_000,
        signal: controller.signal
      })
      const totals: RepairWorkerMetrics = {
        completed: 0,
        missing: 0,
        unresolved: 0,
        invalid: 0,
        errors: 0,
        deferred: 0
      }
      report.claimed = 0
      report.workerResult = totals
      if (targets) report.enqueued = await enqueueRepairTargets(pool, targets)
      const graphRun = createGraphBackfillRun(pool, true)
      const batchSize = graphBatchSize
      // Without a manifest, keep claiming graph-sized batches from the queue until
      // --limit or the runtime budget is reached instead of stopping after one claim.
      const batches: Iterable<RepairTarget[] | undefined> = targets
        ? repairGraphBatches(targets, batchSize)
        : (function* () {
            while (true) yield undefined
          })()
      let visited = 0
      let longestBatchMs = 0
      for (const batch of batches) {
        if (
          controller.signal.aborted ||
          Date.now() + longestBatchMs >= workDeadline ||
          Number(report.claimed) >= limit
        ) {
          report.stoppedForBudget = controller.signal.aborted || Date.now() + longestBatchMs >= workDeadline
          break
        }
        const batchStarted = Date.now()
        const claims = await claimRepairQueue(pool, {
          owner,
          limit: Math.min(batchSize, limit - Number(report.claimed)),
          leaseSeconds,
          recentDays,
          recentOnly: values['recent-only'],
          targets: batch
        })
        if (!targets && claims.length === 0) break
        visited += batch?.length ?? 0
        report.visitedTargets = visited
        report.claimed = Number(report.claimed) + claims.length
        report.activeClaims = claims.length
        saveReport()
        const result = await processClaims(pool, claims, {
          write: true,
          deadline: workDeadline,
          concurrency,
          providerRps,
          provider,
          graphRun,
          graphBatchSize,
          evidenceDir: outputDir,
          signal: controller.signal,
          extraSources
        })
        for (const key of Object.keys(totals) as Array<keyof RepairWorkerMetrics>) totals[key] += result[key]
        longestBatchMs = Math.max(longestBatchMs, Date.now() - batchStarted)
        report.longestBatchMs = longestBatchMs
        report.activeClaims = 0
        report.unvisitedTargets = targets ? targets.length - visited : undefined
        saveReport()
        console.info(JSON.stringify({ stage: 'repair-progress', ...report }))
      }
      report.stoppedForBudget =
        report.stoppedForBudget === true || Date.now() >= workDeadline || controller.signal.aborted
      report.unvisitedTargets = targets ? targets.length - visited : undefined
    } else if (!values.reconcile && manifest) {
      // Dry run of a manifest: price the targets through the same graph without
      // claiming, enqueueing or writing anything.
      report.claimed = 0
      const dryRunOut = join(outputDir, 'dry-run.jsonl')
      report.dryRunEvidence = dryRunOut
      report.dryRunResult = await runGraphBackfill({
        pool,
        manifest,
        out: dryRunOut,
        write: false,
        concurrency,
        providerRps,
        finalizedOnly: true,
        signal: controller.signal,
        extraSources
      })
    } else if (!values.reconcile) {
      report.claimed = 0
      report.workerResult = { completed: 0, missing: 0, unresolved: 0, invalid: 0, errors: 0, deferred: dueBefore }
    }
    report.budgetExhausted = controller.signal.aborted
    report.finishedAt = new Date().toISOString()
    report.durationMs = Date.now() - started
    saveReport()
    process.stdout.write(`${JSON.stringify(report)}\n`)
    reported = true
  } finally {
    try {
      await pool.end()
    } finally {
      clearTimeout(deadlineTimer)
      clearTimeout(hardStopTimer)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
