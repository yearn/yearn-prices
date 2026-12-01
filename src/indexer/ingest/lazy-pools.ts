import { type Hex, parseAbi } from 'viem'
import type { IndexerChainConfig } from '../config'
import type { PoolRecord } from '../dex/types'
import type { IndexerRpc } from '../rpc/client'
import { decodeOrNull, encode, multicall } from '../rpc/multicall'

const POOL_ABI = parseAbi([
  'function factory() view returns (address)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function stable() view returns (bool)'
])

/**
 * Registers v2/v3-family pools from their swap logs when the chain's RPC does
 * not serve the factory's creation logs (Katana before 2026-08-19). A pool is
 * accepted only if its `factory()` is one of the chain's configured sources of
 * the matching kind, so unknown forks stay out.
 */
export async function resolveLazyPools(
  rpc: IndexerRpc,
  chain: IndexerChainConfig,
  candidates: Array<{ poolId: string; kind: 'uniswap-v2' | 'uniswap-v3' }>,
  block: number
): Promise<PoolRecord[]> {
  if (candidates.length === 0) return []
  const factories = new Map(
    chain.sources
      .filter((source) => source.kind === 'uniswap-v2' || source.kind === 'uniswap-v3')
      .map((source) => [source.address.toLowerCase(), source])
  )
  const results = await multicall(
    rpc,
    chain.multicall,
    candidates.flatMap(({ poolId }) =>
      (['factory', 'token0', 'token1', 'stable'] as const).map((fn) => ({
        target: poolId as Hex,
        data: encode(POOL_ABI, fn)
      }))
    ),
    block
  )
  const pools: PoolRecord[] = []
  candidates.forEach(({ poolId, kind }, index) => {
    const at = (offset: number) => results[index * 4 + offset]
    const factory = decodeOrNull<Hex>(POOL_ABI, 'factory', at(0))?.toLowerCase()
    const token0 = decodeOrNull<Hex>(POOL_ABI, 'token0', at(1))?.toLowerCase()
    const token1 = decodeOrNull<Hex>(POOL_ABI, 'token1', at(2))?.toLowerCase()
    const source = factory ? factories.get(factory) : undefined
    if (!source || source.kind !== kind || !token0 || !token1) return
    const stable = decodeOrNull<boolean>(POOL_ABI, 'stable', at(3)) === true
    pools.push({
      chainId: chain.chainId,
      poolId,
      address: poolId,
      source: source.id,
      kind,
      tokens: [token0, token1],
      feePpm: null,
      createdBlock: null,
      meta: {
        ...(kind === 'uniswap-v2' && stable ? { stable: true } : {}),
        ...(kind === 'uniswap-v3' && source.v3State === 'globalState' ? { algebra: true } : {}),
        lazy: true
      }
    })
  })
  return pools
}
