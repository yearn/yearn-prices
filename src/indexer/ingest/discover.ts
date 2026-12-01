import type { IndexerChainConfig } from '../config'
import type { IndexerStore } from '../db/store'
import { linkMetapools } from '../dex/curve'
import { decoderFor } from '../dex/index'
import type { IndexerRpc } from '../rpc/client'

export interface DiscoveryResult {
  source: string
  fromBlock: number
  toBlock: number
  pools: number
  ms: number
}

/**
 * Discovers pools for every configured source up to `toBlock`, resuming from
 * each source's checkpoint. Event-based sources checkpoint after every log
 * chunk; Curve re-enumerates its registries/factories at `toBlock` (upserts are idempotent).
 */
export async function discoverPools(
  rpc: IndexerRpc,
  store: IndexerStore,
  chain: IndexerChainConfig,
  toBlock: number,
  log: (message: string) => void = console.log
): Promise<DiscoveryResult[]> {
  const results: DiscoveryResult[] = []
  for (const source of chain.sources) {
    const stage = `discover:${source.id}`
    const cursor = await store.getCheckpoint(chain.chainId, stage)
    const fromBlock =
      source.kind === 'curve' ? source.fromBlock : Math.max(source.fromBlock, (cursor ?? source.fromBlock - 1) + 1)
    if (cursor !== null && cursor >= toBlock) {
      log(`discover ${source.id}: up to date at ${cursor}`)
      continue
    }
    const started = Date.now()
    let pools = 0
    await decoderFor(source, chain).discover({
      rpc,
      chain,
      source,
      fromBlock,
      toBlock,
      async persist(found, throughBlock) {
        await store.upsertPools(found)
        pools += found.length
        await store.setCheckpoint(chain.chainId, stage, throughBlock)
      }
    })
    const ms = Date.now() - started
    log(
      `discover ${source.id}: ${pools} pool events/records in [${fromBlock}, ${toBlock}] (${(ms / 1000).toFixed(1)}s)`
    )
    results.push({ source: source.id, fromBlock, toBlock, pools, ms })
  }
  const curvePools = await store.poolsByKind(chain.chainId, 'curve')
  const linked = linkMetapools(curvePools)
  if (linked.length) await store.upsertPools(linked)
  log(`discover: linked ${linked.length} Curve metapools to their base pools`)
  return results
}
