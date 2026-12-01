import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeEach, expect, inject, it } from 'vitest'
import { discoverRepairTargets } from '../../scripts/lib/historical-repair'
import type { RepairQueueDb } from '../../src/db/repair-queue'
import { normalizeTokenAddress } from '../../src/utils/chains'
import { currentUtcDayEnd, nowUnix } from '../../src/utils/time'

let pool: Pool
let client: PoolClient
const today = currentUtcDayEnd(nowUnix())
const day = (back: number) => today - back * 86_400
const ROOT = '0x00000000000000000000000000000000000000a1'
const INVENTORIED = '0x00000000000000000000000000000000000000b2'
const db = () => client as unknown as RepairQueueDb

async function price(token: string, timestamp: number, finalized = true) {
  await client.query(
    `INSERT INTO token_prices (chain, token, timestamp, price, source, finalized)
     VALUES ('ethereum', $1, to_timestamp($2), 1, 'derived', $3)`,
    [token, timestamp, finalized]
  )
}

async function queue(token: string, timestamp: number, state: 'pending' | 'parked-invalid') {
  await client.query(
    `INSERT INTO historical_price_repair_queue (chain_id, token, timestamp, completed_at, last_outcome, attempts)
     VALUES (1, $1, to_timestamp($2), $3::timestamptz, $4, $5)`,
    [
      token,
      timestamp,
      state === 'parked-invalid' ? new Date().toISOString() : null,
      state === 'parked-invalid' ? 'invalid' : null,
      state === 'parked-invalid' ? 3 : 0
    ]
  )
}

beforeEach(async () => {
  pool ??= new Pool({ connectionString: inject('databaseUrl'), max: 2 })
  client = await pool.connect()
  await client.query('BEGIN')
})

afterEach(async () => {
  await client.query('ROLLBACK')
  client.release()
})

afterAll(async () => {
  await pool.end()
})

it('discovers every unpriced closed day since inception, including before the first stored price', async () => {
  // Inception six days ago. Stored history starts five days ago and has holes.
  await price(ROOT, day(5))
  await price(ROOT, day(2))
  await price(ROOT, day(1), false) // provisional rows still need a finalized repair
  await price(ROOT, today) // the open day is never a target
  await queue(ROOT, day(4), 'pending')
  await queue(ROOT, day(3), 'parked-invalid')

  const result = await discoverRepairTargets(db(), [], 1, [{ chainId: 1, token: ROOT, since: day(6) - 3_600 }])

  const root = normalizeTokenAddress(ROOT)
  expect(result.targets).toEqual([
    { chainId: 1, token: root, timestamp: day(6) },
    { chainId: 1, token: root, timestamp: day(1) }
  ])
  expect(result.historySelected).toBe(2)
})

it('does not rediscover a parked invalid inventory target that enqueue would never reopen', async () => {
  await client.query(
    `INSERT INTO historical_price_gap_inventory (chain_id, token, timestamp) VALUES (1, $1, to_timestamp($2)), (1, $1, to_timestamp($3))`,
    [INVENTORIED, day(10), day(11)]
  )
  await queue(INVENTORIED, day(10), 'parked-invalid')

  const result = await discoverRepairTargets(db(), [], 1)

  expect(result.inventorySelected).toBe(1)
  expect(result.targets).toEqual([{ chainId: 1, token: normalizeTokenAddress(INVENTORIED), timestamp: day(11) }])
})
