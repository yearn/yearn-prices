import { type Address, decodeFunctionResult, encodeDeployData, encodeFunctionData, type Hex, parseAbi } from 'viem'
import type { MulticallDeployment } from '../config'
import { type IndexerRpc, isTransientRpcError, withTransientRetry } from './client'
import { DEPLOYLESS_CALL_VIA_BYTECODE, MULTICALL3_CREATION_CODE } from './multicall3-bytecode'

export interface Call {
  target: Address
  data: Hex
}

const MULTICALL3_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'
])

const MULTICALL1_ABI = parseAbi([
  'struct Call { address target; bytes callData; }',
  'function aggregate(Call[] calls) returns (uint256 blockNumber, bytes[] returnData)'
])

const MULTICALL2_ABI = parseAbi([
  'struct Call { address target; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function tryAggregate(bool requireSuccess, Call[] calls) returns (Result[] returnData)'
])

/** The newest Multicall deployed at or before `block`, or null (plain eth_call). */
export function multicallForBlock(deployments: MulticallDeployment[], block: number): MulticallDeployment | null {
  let best: MulticallDeployment | null = null
  for (const deployment of deployments) {
    if (block >= deployment.block && (!best || deployment.version > best.version)) best = deployment
  }
  return best
}

export interface MulticallOptions {
  chunkSize?: number
  concurrency?: number
}

/** Runs `worker` over `items` with at most `limit` in flight, preserving order. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Executes read calls at `block` and returns raw return data per call, or null
 * for a reverted/empty call. Uses Multicall3 `aggregate3` when deployed at
 * that block, Multicall2 `tryAggregate(false, …)` before it, Multicall1
 * `aggregate` (all-or-nothing) before that, and plain `eth_call` when none is
 * configured. An aggregate that fails as a whole (a Multicall1 revert, gas,
 * payload size) is split in halves until the failing calls are isolated.
 */
export async function multicall(
  rpc: IndexerRpc,
  deployments: MulticallDeployment[],
  calls: Call[],
  block: number,
  options: MulticallOptions = {}
): Promise<Array<Hex | null>> {
  if (calls.length === 0) return []
  const deployment = multicallForBlock(deployments, block)
  const concurrency = options.concurrency ?? 4
  if (!deployment) {
    rpc.metrics.batchedCalls += calls.length
    return mapLimit(calls, concurrency * 4, (call) => rpc.call(call.target, call.data, block))
  }

  const chunkSize = options.chunkSize ?? 250
  const chunks: Call[][] = []
  for (let index = 0; index < calls.length; index += chunkSize) chunks.push(calls.slice(index, index + chunkSize))
  const results = await mapLimit(chunks, concurrency, (chunk) => aggregate(rpc, deployment, chunk, block))
  return results.flat()
}

async function aggregate(
  rpc: IndexerRpc,
  deployment: MulticallDeployment,
  calls: Call[],
  block: number
): Promise<Array<Hex | null>> {
  if (calls.length === 1) {
    rpc.metrics.batchedCalls += 1
    return [await rpc.call(calls[0].target, calls[0].data, block)]
  }
  const aggregate3 = () =>
    encodeFunctionData({
      abi: MULTICALL3_ABI,
      functionName: 'aggregate3',
      args: [calls.map((call) => ({ target: call.target, allowFailure: true, callData: call.data }))]
    })
  const data =
    deployment.version === 3
      ? aggregate3()
      : deployment.version === 0
        ? encodeDeployData({
            abi: parseAbi(['constructor(bytes, bytes)']),
            bytecode: DEPLOYLESS_CALL_VIA_BYTECODE,
            args: [MULTICALL3_CREATION_CODE, aggregate3()]
          })
        : deployment.version === 2
          ? encodeFunctionData({
              abi: MULTICALL2_ABI,
              functionName: 'tryAggregate',
              args: [false, calls.map((call) => ({ target: call.target, callData: call.data }))]
            })
          : encodeFunctionData({
              abi: MULTICALL1_ABI,
              functionName: 'aggregate',
              args: [calls.map((call) => ({ target: call.target, callData: call.data }))]
            })
  const target = deployment.version === 0 ? null : deployment.address

  let raw: Hex | null
  try {
    raw = await withTransientRetry(rpc.metrics, () => rpc.call(target, data, block))
  } catch (error) {
    if (isTransientRpcError(error)) throw error
    raw = null
  }
  if (raw) {
    rpc.metrics.batchedCalls += calls.length
    if (deployment.version === 1) {
      // Multicall1 reverts as a whole when any call reverts, so a success means every call succeeded.
      const [, returnData] = decodeFunctionResult({
        abi: MULTICALL1_ABI,
        functionName: 'aggregate',
        data: raw
      }) as readonly [bigint, readonly Hex[]]
      return returnData.map((value) => (value !== '0x' ? value : null))
    }
    const decoded = decodeFunctionResult({
      abi: deployment.version === 2 ? MULTICALL2_ABI : MULTICALL3_ABI,
      functionName: deployment.version === 2 ? 'tryAggregate' : 'aggregate3',
      data: raw
    }) as ReadonlyArray<{ success: boolean; returnData: Hex }>
    return decoded.map((result) => (result.success && result.returnData !== '0x' ? result.returnData : null))
  }
  rpc.metrics.splits += 1
  const middle = Math.floor(calls.length / 2)
  const left = await aggregate(rpc, deployment, calls.slice(0, middle), block)
  const right = await aggregate(rpc, deployment, calls.slice(middle), block)
  return [...left, ...right]
}

/** Decodes a call result, returning null for a missing or malformed payload. */
export function decodeOrNull<T>(abi: readonly unknown[], functionName: string, data: Hex | null): T | null {
  if (!data) return null
  try {
    // biome-ignore lint/suspicious/noExplicitAny: callers name the function; viem infers nothing useful across a dynamic name.
    return decodeFunctionResult({ abi: abi as any, functionName, data }) as T
  } catch {
    return null
  }
}

/** Thin wrapper around viem's encoder for ABIs whose function names are dynamic. */
export function encode(abi: readonly unknown[], functionName: string, args: readonly unknown[] = []): Hex {
  // biome-ignore lint/suspicious/noExplicitAny: function names are dynamic; viem cannot infer the argument types.
  return encodeFunctionData({ abi: abi as any, functionName, args: args as any })
}
