import { encodeEventTopics, type Hex, parseAbi } from 'viem'
import { decodeOrNull, encode } from '../rpc/multicall'
import { weightedSpot } from './balancer-v2'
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
  'struct TokenConfig { address token; uint8 tokenType; address rateProvider; bool paysYieldFees; }',
  'struct PoolRoleAccounts { address pauseManager; address swapFeeManager; address poolCreator; }',
  'struct HooksConfig { bool enableHookAdjustedAmounts; bool shouldCallBeforeInitialize; bool shouldCallAfterInitialize; bool shouldCallComputeDynamicSwapFee; bool shouldCallBeforeSwap; bool shouldCallAfterSwap; bool shouldCallBeforeAddLiquidity; bool shouldCallAfterAddLiquidity; bool shouldCallBeforeRemoveLiquidity; bool shouldCallAfterRemoveLiquidity; address hooksContract; }',
  'struct LiquidityManagement { bool disableUnbalancedLiquidity; bool enableAddLiquidityCustom; bool enableRemoveLiquidityCustom; bool enableDonation; }',
  'event PoolRegistered(address indexed pool, address indexed factory, TokenConfig[] tokenConfig, uint256 swapFeePercentage, uint32 pauseWindowEndTime, PoolRoleAccounts roleAccounts, HooksConfig hooksConfig, LiquidityManagement liquidityManagement)',
  'event Swap(address indexed pool, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 swapFeePercentage, uint256 swapFeeAmount)'
])
const VAULT_ABI = parseAbi([
  'struct TokenInfo { uint8 tokenType; address rateProvider; bool paysYieldFees; }',
  'function getPoolTokenInfo(address pool) view returns (address[] tokens, TokenInfo[] tokenInfo, uint256[] balancesRaw, uint256[] lastBalancesLiveScaled18)'
])
const WEIGHTED_ABI = parseAbi(['function getNormalizedWeights() view returns (uint256[])'])

const POOL_REGISTERED = encodeEventTopics({ abi: EVENTS, eventName: 'PoolRegistered' })[0] as Hex
export const BALANCER_V3_SWAP = encodeEventTopics({ abi: EVENTS, eventName: 'Swap' })[0] as Hex

/** Balancer v3: one Vault per chain; pools are keyed by their own address. */
export function balancerV3Decoder(vault: string): DexDecoder {
  const vaultAddress = vault.toLowerCase()
  return {
    kind: 'balancer-v3',

    discover(context) {
      return discoverFromEvents(context, [POOL_REGISTERED], (log) => {
        const args = eventArgs<{ pool: Hex; tokenConfig: ReadonlyArray<{ token: Hex }> }>(EVENTS, 'PoolRegistered', log)
        const pool = args.pool.toLowerCase()
        return [
          {
            chainId: context.chain.chainId,
            poolId: pool,
            address: pool,
            source: context.source.id,
            kind: 'balancer-v3',
            tokens: args.tokenConfig.map((config) => config.token.toLowerCase()).filter((token) => token !== pool),
            feePpm: null,
            createdBlock: logBlock(log),
            meta: {}
          } satisfies PoolRecord
        ]
      })
    },

    swapTopics: [BALANCER_V3_SWAP],

    poolIdOf(log) {
      if (log.topics[0] !== BALANCER_V3_SWAP || log.address.toLowerCase() !== vaultAddress) return null
      return `0x${(log.topics[1] ?? '').slice(26)}`.toLowerCase()
    },

    decodeSwap(log, pool) {
      const args = eventArgs<{ tokenIn: Hex; tokenOut: Hex; amountIn: bigint; amountOut: bigint }>(EVENTS, 'Swap', log)
      const tokenIn = args.tokenIn.toLowerCase()
      const tokenOut = args.tokenOut.toLowerCase()
      if (tokenIn === pool.address || tokenOut === pool.address || args.amountIn === 0n || args.amountOut === 0n)
        return null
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
        { target: vaultAddress as Hex, data: encode(VAULT_ABI, 'getPoolTokenInfo', [pool.address]) },
        { target: pool.address as Hex, data: encode(WEIGHTED_ABI, 'getNormalizedWeights') }
      ]
    },

    decodeState(pool, results, tokens) {
      const info = decodeOrNull<readonly [readonly Hex[], unknown, readonly bigint[], readonly bigint[]]>(
        VAULT_ABI,
        'getPoolTokenInfo',
        results[0]
      )
      if (!info) return null
      const weights = decodeOrNull<readonly bigint[]>(WEIGHTED_ABI, 'getNormalizedWeights', results[1])
      const byToken = new Map<string, { balance: bigint; weight: number | null }>()
      info[0].forEach((token, index) => {
        byToken.set(token.toLowerCase(), {
          balance: info[2][index],
          weight: weights && weights.length === info[0].length ? Number(weights[index]) / 1e18 : null
        })
      })
      const balances = pool.tokens.map((token) => byToken.get(token)?.balance ?? null)
      const spot: SpotQuote[] = []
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
      // Stable and boosted pools price from trades (VWAP) only, as in Balancer v2.
      return { balances, spot, fingerprint: info[2].join(',') }
    }
  }
}
