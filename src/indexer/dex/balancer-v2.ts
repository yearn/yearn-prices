import { encodeEventTopics, type Hex, parseAbi } from 'viem'
import { decodeOrNull, encode } from '../rpc/multicall'
import { discoverFromEvents } from './discovery'
import {
  type DexDecoder,
  decimalsOf,
  eventArgs,
  logBlock,
  logIndex,
  logTimestamp,
  type PoolRecord,
  type SpotQuote,
  toUnits
} from './types'

const EVENTS = parseAbi([
  'event PoolRegistered(bytes32 indexed poolId, address indexed poolAddress, uint8 specialization)',
  'event TokensRegistered(bytes32 indexed poolId, address[] tokens, address[] assetManagers)',
  'event Swap(bytes32 indexed poolId, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut)'
])
const VAULT_ABI = parseAbi([
  'function getPoolTokens(bytes32 poolId) view returns (address[] tokens, uint256[] balances, uint256 lastChangeBlock)'
])
const WEIGHTED_ABI = parseAbi(['function getNormalizedWeights() view returns (uint256[])'])

const POOL_REGISTERED = encodeEventTopics({ abi: EVENTS, eventName: 'PoolRegistered' })[0] as Hex
const TOKENS_REGISTERED = encodeEventTopics({ abi: EVENTS, eventName: 'TokensRegistered' })[0] as Hex
export const BALANCER_V2_SWAP = encodeEventTopics({ abi: EVENTS, eventName: 'Swap' })[0] as Hex

/** Balancer v2 pool address is the first 20 bytes of the pool id. */
export function balancerPoolAddress(poolId: string): string {
  return `0x${poolId.slice(2, 42)}`.toLowerCase()
}

/** Weighted-pool spot: (B_quote / w_quote) / (B_token / w_token). */
export function weightedSpot(
  balanceToken: number,
  weightToken: number,
  balanceQuote: number,
  weightQuote: number
): number {
  return balanceQuote / weightQuote / (balanceToken / weightToken)
}

export function balancerDecoder(vault: string): DexDecoder {
  const vaultAddress = vault.toLowerCase()
  return {
    kind: 'balancer-v2',

    discover(context) {
      return discoverFromEvents(context, [POOL_REGISTERED, TOKENS_REGISTERED], (log) => {
        const poolId = (log.topics[1] ?? '').toLowerCase()
        const address = balancerPoolAddress(poolId)
        let tokens: string[] = []
        let meta: Record<string, unknown> = {}
        if (log.topics[0] === POOL_REGISTERED) {
          const args = eventArgs<{ specialization: number }>(EVENTS, 'PoolRegistered', log)
          meta = { specialization: Number(args.specialization) }
        } else {
          const args = eventArgs<{ tokens: readonly Hex[] }>(EVENTS, 'TokensRegistered', log)
          // Composable pools register their own BPT; it is not a tradable leg for pricing.
          tokens = args.tokens.map((token) => token.toLowerCase()).filter((token) => token !== address)
        }
        return [
          {
            chainId: context.chain.chainId,
            poolId,
            address,
            source: context.source.id,
            kind: 'balancer-v2',
            tokens,
            feePpm: null,
            createdBlock: logBlock(log),
            meta
          } satisfies PoolRecord
        ]
      })
    },

    swapTopics: [BALANCER_V2_SWAP],

    poolIdOf(log) {
      if (log.topics[0] !== BALANCER_V2_SWAP || log.address.toLowerCase() !== vaultAddress) return null
      return (log.topics[1] ?? '').toLowerCase()
    },

    decodeSwap(log, pool) {
      const args = eventArgs<{ tokenIn: Hex; tokenOut: Hex; amountIn: bigint; amountOut: bigint }>(EVENTS, 'Swap', log)
      const tokenIn = args.tokenIn.toLowerCase()
      const tokenOut = args.tokenOut.toLowerCase()
      // Joins/exits through the BPT are not price observations.
      if (tokenIn === pool.address || tokenOut === pool.address) return null
      if (args.amountIn === 0n || args.amountOut === 0n) return null
      return {
        poolId: pool.poolId,
        tokenIn,
        tokenOut,
        amountIn: args.amountIn,
        amountOut: args.amountOut,
        block: logBlock(log),
        timestamp: logTimestamp(log) ?? 0,
        logIndex: logIndex(log)
      }
    },

    stateCalls(pool) {
      return [
        { target: vaultAddress as Hex, data: encode(VAULT_ABI, 'getPoolTokens', [pool.poolId]) },
        { target: pool.address as Hex, data: encode(WEIGHTED_ABI, 'getNormalizedWeights') }
      ]
    },

    decodeState(pool, results, tokens) {
      const poolTokens = decodeOrNull<readonly [readonly Hex[], readonly bigint[], bigint]>(
        VAULT_ABI,
        'getPoolTokens',
        results[0]
      )
      if (!poolTokens) return null
      const weights = decodeOrNull<readonly bigint[]>(WEIGHTED_ABI, 'getNormalizedWeights', results[1])
      const byToken = new Map<string, { balance: bigint; weight: number | null }>()
      poolTokens[0].forEach((token, index) => {
        byToken.set(token.toLowerCase(), {
          balance: poolTokens[1][index],
          weight: weights && weights.length === poolTokens[0].length ? Number(weights[index]) / 1e18 : null
        })
      })
      const balances = pool.tokens.map((token) => byToken.get(token)?.balance ?? null)
      const spot: SpotQuote[] = []
      if (weights) {
        for (let i = 0; i < pool.tokens.length; i += 1) {
          for (let j = i + 1; j < pool.tokens.length; j += 1) {
            const a = byToken.get(pool.tokens[i])
            const b = byToken.get(pool.tokens[j])
            const da = decimalsOf(tokens, pool.tokens[i])
            const db = decimalsOf(tokens, pool.tokens[j])
            if (!a?.weight || !b?.weight || da === null || db === null || a.balance === 0n || b.balance === 0n) continue
            spot.push({
              token: pool.tokens[i],
              quote: pool.tokens[j],
              price: weightedSpot(toUnits(a.balance, da), a.weight, toUnits(b.balance, db), b.weight)
            })
          }
        }
      }
      // Stable/composable pools have no closed-form spot here: they price from trades (VWAP) only.
      return { balances, spot, fingerprint: `${poolTokens[2]}:${poolTokens[1].join(',')}` }
    }
  }
}
