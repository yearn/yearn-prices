import type { DexKind, DexSource, IndexerChainConfig } from '../config'
import { balancerDecoder } from './balancer-v2'
import { balancerV3Decoder } from './balancer-v3'
import { curve } from './curve'
import type { DexDecoder } from './types'
import { uniswapV2 } from './uniswap-v2'
import { uniswapV3 } from './uniswap-v3'
import { uniswapV4Decoder } from './uniswap-v4'

/** One decoder per family; a chain's sources pick theirs by `kind`. */
export function decoderFor(source: DexSource, chain: Pick<IndexerChainConfig, 'wrappedNative'>): DexDecoder {
  switch (source.kind) {
    case 'uniswap-v2':
      return uniswapV2
    case 'uniswap-v3':
      return uniswapV3
    case 'curve':
      return curve
    case 'balancer-v2':
      return balancerDecoder(source.address)
    case 'balancer-v3':
      return balancerV3Decoder(source.address)
    case 'uniswap-v4':
      return uniswapV4Decoder(source, chain.wrappedNative)
  }
}

/** Decoders keyed by family for a chain (Balancer is bound to the chain's vault address). */
export function decodersForChain(chain: IndexerChainConfig): Map<DexKind, DexDecoder> {
  const decoders = new Map<DexKind, DexDecoder>()
  for (const source of chain.sources)
    if (!decoders.has(source.kind)) decoders.set(source.kind, decoderFor(source, chain))
  return decoders
}

export type { DexDecoder, PoolRecord, PoolState, SpotQuote, TokenInfo, Trade } from './types'
