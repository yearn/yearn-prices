import type { Address } from 'viem'
import { CHAINLINK_ETH_QUOTED_FEEDS, CHAINLINK_FEEDS, type EthQuotedFeed } from '../sources/chainlink/feeds'
import { MIN_QUOTE_LIQUIDITY_USD } from '../sources/onchain/adapters/curve-oracle'
import { OTHER_CHAINS } from './chains'

/** Decoder families. Adding a DEX that reuses an existing family is one `DexSource` entry. */
export type DexKind = 'uniswap-v2' | 'uniswap-v3' | 'uniswap-v4' | 'curve' | 'balancer-v2' | 'balancer-v3'

/**
 * Where pools come from. `kind` picks the decoder; the rest is data. A Curve
 * source enumerates `pool_list(i)` on the registry/factory and uses its
 * deployment events only for creation blocks, because most Curve factory
 * events do not carry the pool address.
 */
export interface DexSource {
  /** Stable id, stored on every pool and used as the discovery checkpoint key. */
  id: string
  kind: DexKind
  address: Address
  /** Block the factory/registry was deployed at; discovery starts here. */
  fromBlock: number
  /** Curve only: which `get_dy` index type the pools use. */
  curveVariant?: 'stable' | 'crypto'
  /** Curve only: the source is a registry (has `get_lp_token`) rather than a factory. */
  curveRegistry?: boolean
  /** Uniswap v4 only: the StateView lens used for slot0/liquidity reads. */
  stateView?: Address
  /** v3 family: Algebra pools expose `globalState()` instead of `slot0()`. */
  v3State?: 'slot0' | 'globalState'
  /** Where the address comes from: official docs/GitHub, or verified source (Sourcify) when no doc lists it. */
  citation?: string
}

export interface MulticallDeployment {
  /** 0 = deployless Multicall3 (creation code run inside eth_call), usable at any block. */
  version: 0 | 1 | 2 | 3
  address: Address
  /** First block with code at `address`. */
  block: number
}

export interface IndexerChainConfig {
  chainId: number
  /** Wrapped native token; pools holding native ETH (0xEeee…) are priced as this token. */
  wrappedNative: Address
  /** Newest first. Calls below every deployment block fall back to plain eth_call. */
  multicall: MulticallDeployment[]
  sources: DexSource[]
  /** USD anchors read at each close block: token -> Chainlink USD aggregator. */
  usdFeeds: Readonly<Record<string, Address>>
  /**
   * Canonical bridged tokens priced from the mainnet Chainlink feed of their
   * mainnet counterpart when no native feed answers (lower confidence).
   * `until` (unix seconds) ends the anchor when the bridge failed and the token
   * stopped tracking its mainnet counterpart.
   */
  bridged?: Array<{ token: Address; mainnetToken: Address; until?: number }>
  /** Register v2/v3 pools from swap logs when the RPC lacks the factories' creation logs. */
  lazyDiscovery?: boolean
  /** First block the RPC serves state for (pre-Bedrock Optimism, pre-Nitro Arbitrum are not served). */
  firstServedBlock?: number
  /** ETH-quoted Chainlink feeds (token -> aggregator, priced via the ETH anchor). */
  ethFeeds: Readonly<Record<string, EthQuotedFeed>>
}

export const NATIVE_PLACEHOLDER = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'

export const INDEXER_CHAINS: Readonly<Record<number, IndexerChainConfig>> = {
  1: {
    chainId: 1,
    wrappedNative: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    multicall: [
      { version: 3, address: '0xcA11bde05977b3631167028862bE2a173976CA11', block: 14_353_601 },
      { version: 2, address: '0x5BA1e12693Dc8F9c48aAD8770482f4739bEeD696', block: 12_336_033 },
      { version: 1, address: '0xeefBa1e63905eF1D7ACbA5a8513c70307C1cE441', block: 7_929_876 }
    ],
    sources: [
      {
        id: 'uniswap-v2',
        kind: 'uniswap-v2',
        address: '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f',
        fromBlock: 10_000_835,
        citation: 'https://developers.uniswap.org/llms.mdx/docs/protocols/v2/deployments'
      },
      {
        id: 'sushiswap',
        kind: 'uniswap-v2',
        address: '0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac',
        fromBlock: 10_794_229,
        citation: 'Sourcify: SushiSwapFactory.sol:UniswapV2Factory'
      },
      {
        id: 'uniswap-v3',
        kind: 'uniswap-v3',
        address: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
        fromBlock: 12_369_621,
        citation: 'https://developers.uniswap.org/llms.mdx/docs/protocols/v3/deployments'
      },
      {
        id: 'uniswap-v4',
        kind: 'uniswap-v4',
        address: '0x000000000004444c5dc75cB358380D2e3dE08A90',
        stateView: '0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227',
        fromBlock: 21_688_329,
        citation: 'https://developers.uniswap.org/llms.mdx/docs/protocols/v4/deployments'
      },
      {
        id: 'curve-main-registry',
        kind: 'curve',
        address: '0x90E00ACe148ca3b23Ac1bC8C240C2a7Dd9c2d7f5',
        fromBlock: 12_195_750,
        citation: 'Curve AddressProvider 0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98 get_id_info(0)',
        curveVariant: 'stable',
        curveRegistry: true
      },
      {
        id: 'curve-metapool-factory',
        kind: 'curve',
        address: '0x0959158b6040D32d04c301A72CBFD6b39E21c9AE',
        fromBlock: 11_942_404,
        citation:
          'Superseded Curve metapool factory: no longer listed by the AddressProviders; pool_list read on chain',
        curveVariant: 'stable'
      },
      {
        id: 'curve-factory-v2',
        kind: 'curve',
        address: '0xB9fC157394Af804a3578134A6585C0dc9cc990d4',
        fromBlock: 12_903_979,
        citation: 'Curve AddressProvider 0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98 get_id_info(3)',
        curveVariant: 'stable'
      },
      {
        id: 'curve-crypto-factory',
        kind: 'curve',
        address: '0xF18056Bbd320E96A48e3Fbf8bC061322531aac99',
        fromBlock: 14_005_321,
        citation: 'Curve AddressProvider 0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98 get_id_info(6)',
        curveVariant: 'crypto'
      },
      {
        id: 'curve-crypto-registry',
        kind: 'curve',
        address: '0x8F942C20D02bEfc377D41445793068908E2250D0',
        fromBlock: 13_986_752,
        curveVariant: 'crypto',
        curveRegistry: true,
        citation: 'Curve AddressProvider 0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98 get_id_info(5)'
      },
      {
        id: 'curve-stableswap-ng',
        kind: 'curve',
        address: '0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf',
        fromBlock: 18_427_841,
        citation: 'Curve AddressProvider 0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98 get_id_info(12)',
        curveVariant: 'stable'
      },
      {
        id: 'curve-tricrypto-ng',
        kind: 'curve',
        address: '0x0c0e5f2fF0ff18a3be9b835635039256dC4B4963',
        fromBlock: 17_371_439,
        citation: 'Curve AddressProvider 0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98 get_id_info(11)',
        curveVariant: 'crypto'
      },
      {
        id: 'curve-twocrypto-ng',
        kind: 'curve',
        address: '0x98EE851a00abeE0d95D08cF4CA2BdCE32aeaAF7F',
        fromBlock: 18_867_338,
        citation: 'Curve AddressProvider 0x5ffe7FB82894076ECB99A30D6A32e969e6e35E98 get_id_info(13)',
        curveVariant: 'crypto'
      },
      {
        id: 'balancer-v2',
        kind: 'balancer-v2',
        address: '0xBA12222222228d8Ba445958a75a0704d566BF2C8',
        fromBlock: 12_272_146,
        citation: 'https://github.com/balancer/balancer-deployments (addresses/mainnet.json)'
      }
    ],
    usdFeeds: CHAINLINK_FEEDS[1] ?? {},
    ethFeeds: CHAINLINK_ETH_QUOTED_FEEDS[1] ?? {}
  },
  ...OTHER_CHAINS
}

export function indexerChain(chainId: number): IndexerChainConfig {
  const config = INDEXER_CHAINS[chainId]
  if (!config) throw new Error(`Indexer has no config for chain ${chainId}`)
  return config
}

/** Pricing and quality knobs. Defaults are documented in docs/indexer/README.md. */
export interface PricingOptions {
  /** USD value of the already-priced side a pool must hold to propagate a price (service floor). */
  liquidityFloorUsd: number
  maxHops: number
  /** A candidate further than this from the weighted median is dropped before combining. */
  agreementTolerance: number
  /** A token priced below this confidence is emitted but does not price further tokens. */
  minPropagationConfidence: number
}

export const DEFAULT_PRICING: PricingOptions = {
  liquidityFloorUsd: MIN_QUOTE_LIQUIDITY_USD,
  maxHops: 4,
  agreementTolerance: 0.05,
  minPropagationConfidence: 0.4
}

export interface TradeFilterOptions {
  dustUsd: number
  /** A trade worth more than this share of its pool's previous-close TVL is dropped. */
  maxPoolShare: number
  /** Dune-style band around the 7-day median. */
  medianBand: number
  /** Robust z-score cutoff (|p - median| / (1.4826 * MAD)). */
  madCutoff: number
}

export const DEFAULT_TRADE_FILTERS: TradeFilterOptions = {
  dustUsd: 10,
  maxPoolShare: 0.1,
  medianBand: 3,
  madCutoff: 6
}

/** Days of trade history that keep a pool in the daily state-read set. */
export const ACTIVE_POOL_LOOKBACK_DAYS = 7
