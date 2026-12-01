import type { DexKind, DexSource, IndexerChainConfig } from '../config'
import { balancerDecoder } from './balancer-v2'
import { curve } from './curve'
import type { DexDecoder } from './types'
import { uniswapV2 } from './uniswap-v2'
import { uniswapV3 } from './uniswap-v3'

/** One decoder per family; a chain's sources pick theirs by `kind`. */
export function decoderFor(source: DexSource): DexDecoder {
  switch (source.kind) {
    case 'uniswap-v2':
      return uniswapV2
    case 'uniswap-v3':
      return uniswapV3
    case 'curve':
      return curve
    case 'balancer-v2':
      return balancerDecoder(source.address)
  }
}

/** Decoders keyed by family for a chain (Balancer is bound to the chain's vault address). */
export function decodersForChain(chain: IndexerChainConfig): Map<DexKind, DexDecoder> {
  const decoders = new Map<DexKind, DexDecoder>()
  for (const source of chain.sources) if (!decoders.has(source.kind)) decoders.set(source.kind, decoderFor(source))
  return decoders
}

export type { DexDecoder, PoolRecord, PoolState, SpotQuote, TokenInfo, Trade } from './types'
