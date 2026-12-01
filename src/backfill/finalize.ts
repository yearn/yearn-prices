import { eq, sql } from 'drizzle-orm'
import { database, executeSql } from '../db/orm'
import { tokenPrices } from '../db/schema'
import { isRejectedPrice } from '../prices/rejections'
import { isDefiLlamaSource, type PriceSource } from '../types'
import { chunk } from '../utils/collections'
import { pgTimestampToUnix, unixToIsoTimestamp } from '../utils/time'
import { EXACT_READ_CHUNK_SIZE, FINALIZATION_BATCH_SIZE, FINALIZATION_LOCK_RETRY_LIMIT } from './constants'
import { deleteInventoryRows, type InventoryKey, upsertInventoryRows } from './inventory'
import { priceKey, readPricedKeys } from './priced-keys'

const LOCK_NOT_AVAILABLE = '55P03'
const TIMEOUT_LITERAL_PATTERN = /^\d+(ms|s|min)$/

export const DEFAULT_LOCK_TIMEOUT = '5s'
export const DEFAULT_STATEMENT_TIMEOUT = '30s'

export interface BackfillQueryResult<R = Record<string, unknown>> {
  rows: R[]
}

export interface BackfillClient {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<BackfillQueryResult<R>>
  release(error?: unknown): void
}

export interface BackfillClientPool {
  connect(): Promise<BackfillClient>
}

export interface FinalizationResolution {
  price: number
  symbol: string | null
  confidence: number | null
  source: PriceSource
  observedTimestamp?: number | null
  observationEndpoint?: string | null
}

export interface FinalizationTarget {
  chainId: number
  chain: string
  token: string
  tokenLowercase: string
  eodTimestamp: number
  resolution: FinalizationResolution | null
}

export type FinalizationStatus = 'inserted' | 'skipped_concurrent_existing' | 'unresolved' | 'rejected_implausible'

export interface FinalizationTargetResult {
  chainId: number
  chain: string
  token: string
  tokenLowercase: string
  eodTimestamp: number
  status: FinalizationStatus
}

export interface FinalizationOptions {
  dryRun?: boolean
  /** Treat provisional rows as unresolved so a repair pass can finalize them. */
  finalizedOnly?: boolean
  /**
   * Re-price targets that already have a stored `derived` row: archive that row to
   * `quarantined_token_prices` and replace it with the new resolution, in the same
   * transaction. Rows from other sources are never removed or overwritten.
   */
  replaceDerived?: boolean
  batchSize?: number
  lockRetryLimit?: number
  lockTimeout?: string
  statementTimeout?: string
  readChunkSize?: number
  isPlausible?: (target: FinalizationTarget & { resolution: FinalizationResolution }) => Promise<boolean>
  onBatchStart?: (batchSize: number) => void
  onBatchSettled?: (settled: FinalizationBatchSettled) => void | Promise<void>
}

export interface FinalizationOutcome {
  results: FinalizationTargetResult[]
  inserted: number
  skippedConcurrentExisting: number
  unresolved: number
  rejectedImplausible: number
  lockRetries: number
  lockWaitMs: number
  lockHoldMs: number
}

export interface FinalizationBatchSettled {
  batch: FinalizationTarget[]
  results: FinalizationTargetResult[]
  lockRetries: number
  lockWaitMs: number
  lockHoldMs: number
}

export class FinalizationLockError extends Error {
  readonly attempts: number

  constructor(attempts: number, cause: unknown) {
    super(`Finalization batch failed to acquire the token_prices lock after ${attempts} attempts`)
    this.name = 'FinalizationLockError'
    this.attempts = attempts
    this.cause = cause
  }
}

function timeoutLiteral(value: string): string {
  if (!TIMEOUT_LITERAL_PATTERN.test(value)) {
    throw new Error(`Invalid transaction timeout literal: ${value}`)
  }
  return value
}

function isLockTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('code' in error && error.code === LOCK_NOT_AVAILABLE) return true
  return 'cause' in error && error.cause !== error && isLockTimeout(error.cause)
}

function inventoryKey(target: FinalizationTarget): InventoryKey {
  return {
    chainId: target.chainId,
    tokenLowercase: target.tokenLowercase,
    eodTimestamp: target.eodTimestamp
  }
}

function toResult(target: FinalizationTarget, status: FinalizationStatus): FinalizationTargetResult {
  return {
    chainId: target.chainId,
    chain: target.chain,
    token: target.token,
    tokenLowercase: target.tokenLowercase,
    eodTimestamp: target.eodTimestamp,
    status
  }
}

async function insertResolvedTargets(client: BackfillClient, targets: FinalizationTarget[]): Promise<Set<string>> {
  if (targets.length === 0) {
    return new Set()
  }

  const rows = await database(client)
    .insert(tokenPrices)
    .values(
      targets.map((target) => {
        const resolution = target.resolution as FinalizationResolution
        return {
          chain: target.chain,
          token: target.token,
          timestamp: unixToIsoTimestamp(target.eodTimestamp),
          price: String(resolution.price),
          symbol: resolution.symbol,
          confidence: resolution.confidence == null ? null : String(resolution.confidence),
          source: resolution.source,
          finalized: true,
          observedAt: resolution.observedTimestamp == null ? null : unixToIsoTimestamp(resolution.observedTimestamp),
          observationEndpoint: resolution.observationEndpoint ?? null
        }
      })
    )
    .onConflictDoUpdate({
      target: [tokenPrices.chain, tokenPrices.token, tokenPrices.timestamp, tokenPrices.source],
      set: {
        price: sql`excluded.price`,
        symbol: sql`coalesce(excluded.symbol, ${tokenPrices.symbol})`,
        confidence: sql`excluded.confidence`,
        finalized: true,
        observedAt: sql`excluded.observed_at`,
        observationEndpoint: sql`excluded.observation_endpoint`,
        updatedAt: sql`now()`
      },
      setWhere: eq(tokenPrices.finalized, false)
    })
    .returning({ chain: tokenPrices.chain, token: tokenPrices.token, timestamp: tokenPrices.timestamp })

  const inserted = new Set<string>()
  for (const row of rows) {
    inserted.add(priceKey(row.chain as string, row.token as string, pgTimestampToUnix(row.timestamp as string | Date)))
  }
  return inserted
}

const REPLACED_DERIVED_REASON = 'replaced-derived-reprice'

/** Archive and remove the stored `derived` rows of targets that are about to be re-priced. */
async function archiveDerivedRows(client: BackfillClient, targets: FinalizationTarget[]): Promise<void> {
  for (const part of chunk(targets, EXACT_READ_CHUNK_SIZE)) {
    const requested = sql.join(
      part.map(
        (target) =>
          sql`(${target.chain}::varchar, ${target.tokenLowercase}::varchar, ${unixToIsoTimestamp(target.eodTimestamp)}::timestamptz)`
      ),
      sql`, `
    )
    await executeSql(
      client,
      sql`WITH requested(chain, token, timestamp) AS (VALUES ${requested}),
        removed AS (
          DELETE FROM token_prices tp USING requested r
          WHERE tp.chain = r.chain AND lower(tp.token) = r.token AND tp.timestamp = r.timestamp
            AND tp.source = 'derived'
          RETURNING tp.*
        )
        INSERT INTO quarantined_token_prices (original_row, reason)
        SELECT to_jsonb(removed), ${REPLACED_DERIVED_REASON} FROM removed`
    )
  }
}

async function applyBatch(
  client: BackfillClient,
  batch: FinalizationTarget[],
  readChunkSize: number,
  write: boolean,
  finalizedOnly: boolean,
  replaceDerived = false
): Promise<FinalizationTargetResult[]> {
  // A re-price replaces stored rows on purpose, so existing coverage is not a skip.
  const priced = replaceDerived
    ? new Set<string>()
    : await readPricedKeys(client, batch, readChunkSize, { finalizedOnly })

  const concurrent: FinalizationTarget[] = []
  const resolved: FinalizationTarget[] = []
  const unresolved: FinalizationTarget[] = []

  for (const target of batch) {
    if (priced.has(priceKey(target.chain, target.token, target.eodTimestamp))) {
      concurrent.push(target)
    } else if (target.resolution) {
      resolved.push(target)
    } else {
      unresolved.push(target)
    }
  }

  if (!write) {
    return [
      ...concurrent.map((target) => toResult(target, 'skipped_concurrent_existing')),
      ...resolved.map((target) => toResult(target, 'inserted')),
      ...unresolved.map((target) => toResult(target, 'unresolved'))
    ]
  }

  if (replaceDerived) await archiveDerivedRows(client, resolved)
  const insertedKeys = await insertResolvedTargets(client, resolved)
  const contested = resolved.filter(
    (target) => !insertedKeys.has(priceKey(target.chain, target.token, target.eodTimestamp))
  )
  const contestedPriced =
    contested.length > 0 ? await readPricedKeys(client, contested, readChunkSize, { finalizedOnly }) : new Set<string>()

  const results: FinalizationTargetResult[] = [
    ...concurrent.map((target) => toResult(target, 'skipped_concurrent_existing'))
  ]
  const settled: FinalizationTarget[] = [...concurrent]
  const stillUnresolved: FinalizationTarget[] = [...unresolved]

  for (const target of resolved) {
    const key = priceKey(target.chain, target.token, target.eodTimestamp)
    if (insertedKeys.has(key)) {
      results.push(toResult(target, 'inserted'))
      settled.push(target)
      continue
    }
    if (contestedPriced.has(key)) {
      results.push(toResult(target, 'skipped_concurrent_existing'))
      settled.push(target)
      continue
    }
    results.push(toResult(target, 'unresolved'))
    stillUnresolved.push(target)
  }

  results.push(...unresolved.map((target) => toResult(target, 'unresolved')))

  await deleteInventoryRows(client, settled.map(inventoryKey))
  await upsertInventoryRows(client, stillUnresolved.map(inventoryKey))

  return results
}

async function finalizeBatch(
  pool: BackfillClientPool,
  batch: FinalizationTarget[],
  options: Required<
    Omit<FinalizationOptions, 'dryRun' | 'batchSize' | 'isPlausible' | 'onBatchStart' | 'onBatchSettled'>
  >
): Promise<{ results: FinalizationTargetResult[]; lockRetries: number; lockWaitMs: number; lockHoldMs: number }> {
  const lockTimeout = timeoutLiteral(options.lockTimeout)
  const statementTimeout = timeoutLiteral(options.statementTimeout)
  let retries = 0

  for (;;) {
    const client = await pool.connect()
    let committed = false
    let releaseError: unknown
    try {
      await executeSql(client, sql`BEGIN`)
      await executeSql(client, sql`SET LOCAL lock_timeout = '${sql.raw(lockTimeout)}'`)
      await executeSql(client, sql`SET LOCAL statement_timeout = '${sql.raw(statementTimeout)}'`)
      const lockRequestedAt = Date.now()
      await executeSql(client, sql`LOCK TABLE token_prices IN SHARE ROW EXCLUSIVE MODE`)
      const lockAcquiredAt = Date.now()
      const results = await applyBatch(
        client,
        batch,
        options.readChunkSize,
        true,
        options.finalizedOnly,
        options.replaceDerived
      )
      await executeSql(client, sql`COMMIT`)
      committed = true
      return {
        results,
        lockRetries: retries,
        lockWaitMs: lockAcquiredAt - lockRequestedAt,
        lockHoldMs: Date.now() - lockAcquiredAt
      }
    } catch (error) {
      if (!committed) {
        try {
          await executeSql(client, sql`ROLLBACK`)
        } catch (rollbackError) {
          releaseError = rollbackError
        }
      }
      if (!isLockTimeout(error)) {
        throw error
      }
      if (retries >= options.lockRetryLimit) {
        throw new FinalizationLockError(retries + 1, error)
      }
      retries += 1
    } finally {
      client.release(releaseError)
    }
  }
}

async function finalizeDryRun(
  pool: BackfillClientPool,
  batch: FinalizationTarget[],
  readChunkSize: number,
  finalizedOnly: boolean,
  replaceDerived: boolean
): Promise<FinalizationTargetResult[]> {
  const client = await pool.connect()
  try {
    return await applyBatch(client, batch, readChunkSize, false, finalizedOnly, replaceDerived)
  } finally {
    client.release()
  }
}

export async function finalizeBackfillTargets(
  pool: BackfillClientPool,
  targets: FinalizationTarget[],
  options: FinalizationOptions = {}
): Promise<FinalizationOutcome> {
  const batchSize = options.batchSize ?? FINALIZATION_BATCH_SIZE
  const transactionOptions = {
    lockRetryLimit: options.lockRetryLimit ?? FINALIZATION_LOCK_RETRY_LIMIT,
    lockTimeout: options.lockTimeout ?? DEFAULT_LOCK_TIMEOUT,
    statementTimeout: options.statementTimeout ?? DEFAULT_STATEMENT_TIMEOUT,
    readChunkSize: options.readChunkSize ?? EXACT_READ_CHUNK_SIZE,
    finalizedOnly: options.finalizedOnly ?? false,
    replaceDerived: options.replaceDerived ?? false
  }

  const results: FinalizationTargetResult[] = []
  let lockRetries = 0
  let lockWaitMs = 0
  let lockHoldMs = 0

  for (const unchecked of chunk(targets, batchSize)) {
    const { isPlausible } = options
    const rejected = new Set<string>()
    const batch = await Promise.all(
      unchecked.map(async (target) => {
        const { resolution } = target
        if (!resolution || !isDefiLlamaSource(resolution.source)) return target
        let plausible = !isRejectedPrice(target.chain, target.token, target.eodTimestamp, resolution.source)
        try {
          if (plausible && isPlausible) plausible = await isPlausible({ ...target, resolution })
        } catch (error) {
          console.warn(
            `finalize:plausibility-skipped ${target.chain}:${target.token} ${target.eodTimestamp} ${error instanceof Error ? error.message : String(error)}`
          )
        }
        if (plausible) return target
        rejected.add(priceKey(target.chain, target.token, target.eodTimestamp))
        return { ...target, resolution: null }
      })
    )
    const remap = (batchResults: FinalizationTargetResult[]) =>
      batchResults.map((result) =>
        result.status === 'unresolved' && rejected.has(priceKey(result.chain, result.token, result.eodTimestamp))
          ? { ...result, status: 'rejected_implausible' as const }
          : result
      )
    options.onBatchStart?.(batch.length)
    if (options.dryRun) {
      const dryResults = remap(
        await finalizeDryRun(
          pool,
          batch,
          transactionOptions.readChunkSize,
          transactionOptions.finalizedOnly,
          transactionOptions.replaceDerived
        )
      )
      results.push(...dryResults)
      await options.onBatchSettled?.({ batch, results: dryResults, lockRetries: 0, lockWaitMs: 0, lockHoldMs: 0 })
      continue
    }

    const settled = await finalizeBatch(pool, batch, transactionOptions)
    const outcome = { ...settled, results: remap(settled.results) }
    results.push(...outcome.results)
    lockRetries += outcome.lockRetries
    lockWaitMs += outcome.lockWaitMs
    lockHoldMs += outcome.lockHoldMs
    await options.onBatchSettled?.({
      batch,
      results: outcome.results,
      lockRetries: outcome.lockRetries,
      lockWaitMs: outcome.lockWaitMs,
      lockHoldMs: outcome.lockHoldMs
    })
  }

  return {
    results,
    inserted: results.filter((result) => result.status === 'inserted').length,
    skippedConcurrentExisting: results.filter((result) => result.status === 'skipped_concurrent_existing').length,
    unresolved: results.filter((result) => result.status === 'unresolved').length,
    rejectedImplausible: results.filter((result) => result.status === 'rejected_implausible').length,
    lockRetries,
    lockWaitMs,
    lockHoldMs
  }
}
