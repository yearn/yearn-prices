import { decodeFunctionData, encodeAbiParameters, type Hex, parseAbi } from 'viem'
import { describe, expect, it } from 'vitest'
import type { MulticallDeployment } from '../../src/indexer/config'
import { findBlockAtOrBefore } from '../../src/indexer/rpc/blocks'
import { isTimeoutError, isTransientRpcError, type RawLog } from '../../src/indexer/rpc/client'
import { fetchLogsAdaptive } from '../../src/indexer/rpc/logs'
import { multicall, multicallForBlock } from '../../src/indexer/rpc/multicall'
import { fakeRpc } from './fake-rpc'

const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11'
const MC2 = '0x5BA1e12693Dc8F9c48aAD8770482f4739bEeD696'
const MC1 = '0xeefBa1e63905eF1D7ACbA5a8513c70307C1cE441'
const DEPLOYMENTS: MulticallDeployment[] = [
  { version: 3, address: MC3, block: 14_353_601 },
  { version: 2, address: MC2, block: 12_336_033 }
]
const WITH_MC1: MulticallDeployment[] = [...DEPLOYMENTS, { version: 1, address: MC1, block: 7_929_876 }]
const AGG1 = parseAbi([
  'struct Call { address target; bytes callData; }',
  'function aggregate(Call[] calls) returns (uint256 blockNumber, bytes[] returnData)'
])
const AGG3 = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'function aggregate3(Call3[] calls) payable returns ((bool success, bytes returnData)[])'
])
const TRY = parseAbi([
  'struct Call { address target; bytes callData; }',
  'function tryAggregate(bool requireSuccess, Call[] calls) returns ((bool success, bytes returnData)[])'
])
const RESULT_TYPE = [
  {
    type: 'tuple[]',
    components: [
      { type: 'bool', name: 'success' },
      { type: 'bytes', name: 'returnData' }
    ]
  }
] as const

const target = '0x0000000000000000000000000000000000000001'
const word = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex

describe('multicallForBlock', () => {
  it('picks the newest deployment at or before the block, and none before Multicall2', () => {
    expect(multicallForBlock(DEPLOYMENTS, 12_000_000)).toBeNull()
    expect(multicallForBlock(DEPLOYMENTS, 12_336_033)?.version).toBe(2)
    expect(multicallForBlock(DEPLOYMENTS, 14_353_600)?.version).toBe(2)
    expect(multicallForBlock(DEPLOYMENTS, 14_353_601)?.version).toBe(3)
  })
})

describe('multicall', () => {
  const calls = [1, 2, 3].map((n) => ({ target, data: word(n) }))

  it('uses aggregate3 at a Multicall3 block and maps failures to null', async () => {
    const rpc = fakeRpc({
      call: (to, data) => {
        expect(to).toBe(MC3)
        const { args } = decodeFunctionData({ abi: AGG3, data })
        const inner = args[0] as ReadonlyArray<{ callData: Hex }>
        return encodeAbiParameters(RESULT_TYPE, [
          inner.map((call) => ({ success: call.callData !== word(2), returnData: call.callData }))
        ])
      }
    })
    expect(await multicall(rpc, DEPLOYMENTS, calls, 15_000_000)).toEqual([word(1), null, word(3)])
    expect(rpc.metrics.calls.eth_call).toBe(1)
  })

  it('uses Multicall2 tryAggregate between the deployments', async () => {
    const rpc = fakeRpc({
      call: (to, data) => {
        expect(to).toBe(MC2)
        const { args } = decodeFunctionData({ abi: TRY, data })
        expect(args[0]).toBe(false)
        const inner = args[1] as ReadonlyArray<{ callData: Hex }>
        return encodeAbiParameters(RESULT_TYPE, [inner.map((call) => ({ success: true, returnData: call.callData }))])
      }
    })
    expect(await multicall(rpc, DEPLOYMENTS, calls, 13_000_000)).toEqual([word(1), word(2), word(3)])
  })

  it('uses all-or-nothing Multicall1 before Multicall2 and bisects around a reverting call', async () => {
    const rpc = fakeRpc({
      call: (to, data) => {
        if (to !== MC1) return data === word(2) ? null : data
        const inner = decodeFunctionData({ abi: AGG1, data }).args[0] as ReadonlyArray<{ callData: Hex }>
        if (inner.some((call) => call.callData === word(2))) return null
        return encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes[]' }], [1n, inner.map((call) => call.callData)])
      }
    })
    expect(multicallForBlock(WITH_MC1, 11_000_000)?.version).toBe(1)
    expect(await multicall(rpc, WITH_MC1, calls, 11_000_000)).toEqual([word(1), null, word(3)])
    expect(rpc.metrics.calls.eth_call).toBeLessThan(6)
  })

  it('falls back to one eth_call per call before any Multicall', async () => {
    const rpc = fakeRpc({ call: (to, data) => (to === target ? data : null) })
    expect(await multicall(rpc, DEPLOYMENTS, calls, 11_000_000)).toEqual([word(1), word(2), word(3)])
    expect(rpc.metrics.calls.eth_call).toBe(3)
  })

  it('splits an aggregate that fails as a whole until the bad call is isolated', async () => {
    const rpc = fakeRpc({
      call: (to, data) => {
        if (to !== MC3) return data === word(2) ? null : data
        const inner = decodeFunctionData({ abi: AGG3, data }).args[0] as ReadonlyArray<{ callData: Hex }>
        if (inner.some((call) => call.callData === word(2))) return null // whole aggregate reverts
        return encodeAbiParameters(RESULT_TYPE, [inner.map((call) => ({ success: true, returnData: call.callData }))])
      }
    })
    expect(await multicall(rpc, DEPLOYMENTS, calls, 15_000_000)).toEqual([word(1), null, word(3)])
    expect(rpc.metrics.splits).toBeGreaterThan(0)
  })
})

describe('fetchLogsAdaptive', () => {
  const log = (block: number): RawLog => ({
    address: target,
    topics: [],
    data: '0x',
    blockNumber: `0x${block.toString(16)}`,
    logIndex: '0x0',
    transactionHash: '0x'
  })

  it('halves the span on "too many results" and covers the range without gaps', async () => {
    const rpc = fakeRpc({
      getLogs: (_filter, from, to) => {
        if (to - from + 1 > 100) throw new Error('query returned more than 10000 results')
        return Array.from({ length: to - from + 1 }, (_, i) => log(from + i))
      }
    })
    const seen: number[] = []
    const ranges: Array<[number, number]> = []
    await fetchLogsAdaptive(
      rpc,
      { topics: [] },
      1,
      1_000,
      { initialSpan: 800, maxSpan: 1_000, targetLogs: 10_000 },
      (logs, from, to) => {
        ranges.push([from, to])
        seen.push(...logs.map((item) => Number.parseInt(item.blockNumber, 16)))
      }
    )
    expect(seen).toEqual(Array.from({ length: 1_000 }, (_, i) => i + 1))
    for (let i = 1; i < ranges.length; i += 1) expect(ranges[i][0]).toBe(ranges[i - 1][1] + 1)
    expect(rpc.metrics.splits).toBeGreaterThan(0)
  })

  it('gives up on a single block that keeps failing', async () => {
    const rpc = fakeRpc({
      getLogs: () => {
        throw new Error('response size exceeded')
      }
    })
    await expect(
      fetchLogsAdaptive(rpc, { topics: [] }, 1, 1, { initialSpan: 1, maxSpan: 1, maxSingleBlockAttempts: 1 }, () => {})
    ).rejects.toThrow('response size exceeded')
  })
})

describe('findBlockAtOrBefore', () => {
  it('returns the last block at or before the timestamp', async () => {
    // Block n has timestamp 1000 + 12n, except a missed slot after block 500.
    const timestamps = (block: number) => 1_000 + block * 12 + (block > 500 ? 12 : 0)
    const rpc = fakeRpc({ head: 10_000, timestamps })
    for (const ts of [1_000 + 12 * 300, 1_000 + 12 * 300 + 5, 1_000 + 12 * 501 + 6, 1_000 + 12 * 9_000]) {
      const block = await findBlockAtOrBefore(rpc, ts)
      expect(timestamps(block)).toBeLessThanOrEqual(ts)
      expect(timestamps(block + 1)).toBeGreaterThan(ts)
    }
  })

  it('starts from the hint without reading pruned history', async () => {
    const timestamps = (block: number) => {
      if (block < 5_000) throw new Error(`block ${block} could not be found`)
      return block * 2
    }
    const rpc = fakeRpc({ head: 20_000, timestamps })
    const block = await findBlockAtOrBefore(rpc, 30_001, { block: 6_000, timestamp: 12_000 })
    expect(block).toBe(15_000)
  })
})

describe('indexerRpcSource', () => {
  it('prefers a dedicated INDEXER_RPC_URL_<id> over the live RPC_URL_<id>', async () => {
    const { indexerRpcSource } = await import('../../src/indexer/rpc/client')
    expect(indexerRpcSource(8453, { RPC_URL_8453: 'https://live' })).toEqual({
      shared: true,
      env: { RPC_URL_8453: 'https://live' }
    })
    expect(indexerRpcSource(8453, { RPC_URL_8453: 'https://live', INDEXER_RPC_URL_8453: 'https://own' })).toEqual({
      shared: false,
      env: { RPC_URL_8453: 'https://own' }
    })
  })
})

describe('RPC error classes', () => {
  it('retries provider glitches and timeouts, not reverts', () => {
    expect(isTransientRpcError(new Error("Cannot destructure property 'error' from null or undefined value"))).toBe(
      true
    )
    expect(isTransientRpcError(new Error('HTTP 429 Too Many Requests'))).toBe(true)
    expect(isTransientRpcError(new Error('execution reverted'))).toBe(false)
    expect(isTimeoutError(new Error('The request took too long to respond.'))).toBe(true)
    expect(isTransientRpcError(new Error('The request took too long to respond.'))).toBe(false)
  })
})
