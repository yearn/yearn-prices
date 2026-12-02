import { encodeEventTopics, type Hex, parseAbi, parseAbiItem } from 'viem'
import { NATIVE_PLACEHOLDER } from '../config'
import type { RawLog } from '../rpc/client'
import { fetchLogsAdaptive } from '../rpc/logs'
import { type Call, decodeOrNull, encode, multicall } from '../rpc/multicall'
import {
  type DexDecoder,
  decimalsOf,
  logBlock,
  logIndex,
  logTimestamp,
  type PoolRecord,
  type SpotQuote,
  toUnits
} from './types'

const MAX_COINS = 8
const FEE_DENOMINATOR = 1e10

const ENUM_ABI = parseAbi([
  'function pool_count() view returns (uint256)',
  'function pool_list(uint256) view returns (address)',
  'function get_lp_token(address) view returns (address)'
])
const COINS_U256 = parseAbi([
  'function coins(uint256) view returns (address)',
  'function balances(uint256) view returns (uint256)'
])
const COINS_I128 = parseAbi([
  'function coins(int128) view returns (address)',
  'function balances(int128) view returns (uint256)'
])
const DY_I128 = parseAbi([
  'function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)',
  'function get_dy_underlying(int128 i, int128 j, uint256 dx) view returns (uint256)'
])
const DY_U256 = parseAbi(['function get_dy(uint256 i, uint256 j, uint256 dx) view returns (uint256)'])
const FEE_ABI = parseAbi(['function fee() view returns (uint256)'])

/** Deployment events, used only to recover creation blocks (most do not carry the pool address). */
const DEPLOY_EVENTS = [
  'event PoolAdded(address indexed pool, bytes rate_method_id)',
  'event PlainPoolDeployed(address[4] coins, uint256 A, uint256 fee, address deployer)',
  'event PlainPoolDeployed(address[] coins, uint256 A, uint256 fee, address deployer)',
  'event MetaPoolDeployed(address coin, address base_pool, uint256 A, uint256 fee, address deployer)',
  'event CryptoPoolDeployed(address token, address[2] coins, uint256 A, uint256 gamma, uint256 mid_fee, uint256 out_fee, uint256 allowed_extra_profit, uint256 fee_gamma, uint256 adjustment_step, uint256 admin_fee, uint256 ma_half_time, uint256 initial_price, address deployer)',
  'event TricryptoPoolDeployed(address pool, string name, string symbol, address weth, address[3] coins, address math, bytes32 salt, uint256 packed_precisions, uint256 packed_A_gamma, uint256 packed_fee_params, uint256 packed_rebalancing_params, uint256 packed_prices, address deployer)',
  'event TwocryptoPoolDeployed(address pool, string name, string symbol, address[2] coins, address math, bytes32 salt, uint256[2] precisions, uint256 packed_A_gamma, uint256 packed_fee_params, uint256 packed_rebalancing_params, uint256 initial_price, address deployer)'
].map((signature) => parseAbiItem(signature))
const DEPLOY_TOPICS = DEPLOY_EVENTS.map((event) => encodeEventTopics({ abi: [event] })[0] as Hex)
const POOL_ADDED = DEPLOY_TOPICS[0]
const POOL_IN_DATA = new Set([DEPLOY_TOPICS[5], DEPLOY_TOPICS[6]])

const EXCHANGE_EVENTS = parseAbi([
  'event TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)',
  'event TokenExchangeUnderlying(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)',
  'event TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought)',
  'event TokenExchange(address indexed buyer, uint256 sold_id, uint256 tokens_sold, uint256 bought_id, uint256 tokens_bought, uint256 fee, uint256 packed_price_scale)'
])
export const CURVE_SWAP_TOPICS = EXCHANGE_EVENTS.map((event) => encodeEventTopics({ abi: [event] })[0] as Hex)
const EXCHANGE_UNDERLYING = CURVE_SWAP_TOPICS[1]

export interface CurveMeta {
  /** ABI of `coins`/`balances` indices. */
  indexAbi: 'uint256' | 'int128'
  /** ABI of `get_dy` indices. */
  variant: 'stable' | 'crypto'
  lpToken: string
  nativeIndex?: number
  basePool?: string
  /** Metapool underlying coins: [meta coin, ...base pool coins]. */
  underlying?: string[]
}

function word(data: Hex, index: number): bigint {
  const start = 2 + index * 64
  return BigInt(`0x${data.slice(start, start + 64)}`)
}

function mapNative(coin: string, wrappedNative: string): string {
  return coin === NATIVE_PLACEHOLDER ? wrappedNative : coin
}

async function deploymentBlocks(
  context: Parameters<DexDecoder['discover']>[0],
  pools: string[]
): Promise<Map<string, number>> {
  const logs: RawLog[] = []
  await fetchLogsAdaptive(
    context.rpc,
    { address: context.source.address, topics: [DEPLOY_TOPICS] },
    context.source.fromBlock,
    context.toBlock,
    { initialSpan: 1_000_000, maxSpan: 4_000_000, targetLogs: 8_000 },
    (chunk) => {
      logs.push(...chunk)
    }
  )
  logs.sort((a, b) => logBlock(a) - logBlock(b) || logIndex(a) - logIndex(b))
  const blocks = new Map<string, number>()
  // A registry's PoolAdded marks when a pool was registered, which can be long after it was
  // created (Fantom's 2pool: created April 2021, registered September 2021). Using it as the
  // creation block would hide the pool before registration, so registries record no block.
  const deployments = logs.filter((log) => log.topics[0] !== POOL_ADDED)
  for (const log of deployments) {
    if (POOL_IN_DATA.has(log.topics[0])) blocks.set(`0x${log.data.slice(26, 66)}`.toLowerCase(), logBlock(log))
  }
  // Factories whose events lack the pool: the i-th deployment is pool_list(i) when the counts agree.
  if (blocks.size === 0 && deployments.length === pools.length && !context.source.curveRegistry) {
    pools.forEach((pool, index) => {
      blocks.set(pool, logBlock(deployments[index]))
    })
  }
  return blocks
}

export const curve: DexDecoder = {
  kind: 'curve',

  async discover(context) {
    const { rpc, chain, source, toBlock } = context
    const target = source.address as Hex
    const [countRaw] = await multicall(
      rpc,
      chain.multicall,
      [{ target, data: encode(ENUM_ABI, 'pool_count') }],
      toBlock
    )
    const count = Number(decodeOrNull<bigint>(ENUM_ABI, 'pool_count', countRaw) ?? 0n)
    const listRaw = await multicall(
      rpc,
      chain.multicall,
      Array.from({ length: count }, (_, index) => ({ target, data: encode(ENUM_ABI, 'pool_list', [BigInt(index)]) })),
      toBlock
    )
    const pools = listRaw
      .map((raw) => decodeOrNull<Hex>(ENUM_ABI, 'pool_list', raw)?.toLowerCase())
      .filter((pool): pool is string => !!pool && pool !== '0x0000000000000000000000000000000000000000')

    const coinCalls: Call[] = []
    for (const pool of pools) {
      for (let index = 0; index < MAX_COINS; index += 1) {
        coinCalls.push({ target: pool as Hex, data: encode(COINS_U256, 'coins', [BigInt(index)]) })
        coinCalls.push({ target: pool as Hex, data: encode(COINS_I128, 'coins', [BigInt(index)]) })
      }
      if (source.curveRegistry) coinCalls.push({ target, data: encode(ENUM_ABI, 'get_lp_token', [pool]) })
    }
    const coinResults = await multicall(rpc, chain.multicall, coinCalls, toBlock)
    const created = await deploymentBlocks(context, pools)
    const perPool = MAX_COINS * 2 + (source.curveRegistry ? 1 : 0)
    const wrapped = chain.wrappedNative.toLowerCase()

    const records: PoolRecord[] = []
    pools.forEach((pool, poolIndex) => {
      const results = coinResults.slice(poolIndex * perPool, (poolIndex + 1) * perPool)
      const indexAbi: CurveMeta['indexAbi'] = results[0] ? 'uint256' : 'int128'
      const offset = indexAbi === 'uint256' ? 0 : 1
      const coins: string[] = []
      let nativeIndex: number | undefined
      for (let index = 0; index < MAX_COINS; index += 1) {
        const coin = decodeOrNull<Hex>(COINS_U256, 'coins', results[index * 2 + offset])?.toLowerCase()
        if (!coin || coin === '0x0000000000000000000000000000000000000000') break
        if (coin === NATIVE_PLACEHOLDER) nativeIndex = index
        coins.push(mapNative(coin, wrapped))
      }
      if (coins.length < 2) return
      const lpToken = source.curveRegistry
        ? (decodeOrNull<Hex>(ENUM_ABI, 'get_lp_token', results[MAX_COINS * 2])?.toLowerCase() ?? pool)
        : pool
      const meta: CurveMeta = {
        indexAbi,
        variant: source.curveVariant ?? 'stable',
        lpToken,
        ...(nativeIndex !== undefined ? { nativeIndex } : {})
      }
      records.push({
        chainId: chain.chainId,
        poolId: pool,
        address: pool,
        source: source.id,
        kind: 'curve',
        tokens: coins,
        feePpm: null,
        createdBlock: created.get(pool) ?? null,
        meta: meta as unknown as Record<string, unknown>
      })
    })
    await context.persist(records, toBlock)
  },

  swapTopics: CURVE_SWAP_TOPICS,

  poolIdOf(log) {
    return CURVE_SWAP_TOPICS.includes(log.topics[0]) ? log.address.toLowerCase() : null
  },

  decodeSwap(log, pool) {
    const meta = pool.meta as unknown as CurveMeta
    const coins = log.topics[0] === EXCHANGE_UNDERLYING ? meta.underlying : pool.tokens
    if (!coins) return null
    const soldId = Number(word(log.data, 0))
    const amountIn = word(log.data, 1)
    const boughtId = Number(word(log.data, 2))
    const amountOut = word(log.data, 3)
    const tokenIn = coins[soldId]
    const tokenOut = coins[boughtId]
    if (!tokenIn || !tokenOut || tokenIn === tokenOut || amountIn === 0n || amountOut === 0n) return null
    return {
      poolId: pool.poolId,
      tokenIn,
      tokenOut,
      amountIn,
      amountOut,
      block: logBlock(log),
      timestamp: logTimestamp(log) ?? 0,
      logIndex: logIndex(log)
    }
  },

  stateCalls(pool) {
    const meta = pool.meta as unknown as CurveMeta
    const abi = meta.indexAbi === 'uint256' ? COINS_U256 : COINS_I128
    return [
      ...pool.tokens.map((_, index) => ({
        target: pool.address as Hex,
        data: encode(abi, 'balances', [BigInt(index)])
      })),
      { target: pool.address as Hex, data: encode(FEE_ABI, 'fee') }
    ]
  },

  decodeState(pool, results) {
    const balances = pool.tokens.map((_, index) => decodeOrNull<bigint>(COINS_U256, 'balances', results[index]))
    if (balances.every((balance) => balance === null)) return null
    const fee = decodeOrNull<bigint>(FEE_ABI, 'fee', results[pool.tokens.length])
    return {
      balances,
      spot: [],
      fingerprint: `${balances.join(',')}:${fee ?? ''}`,
      fee: fee === null ? null : Number(fee) / FEE_DENOMINATOR
    }
  },

  quoteCalls(pool, state) {
    const meta = pool.meta as unknown as CurveMeta
    const calls: Call[] = []
    const target = pool.address as Hex
    const dyAbi = meta.variant === 'crypto' ? DY_U256 : DY_I128
    for (const [i, j] of pairs(pool.tokens.length)) {
      const dxI = probeAmount(state.balances[i])
      const dxJ = probeAmount(state.balances[j])
      calls.push({ target, data: encode(dyAbi, 'get_dy', [BigInt(i), BigInt(j), dxI]) })
      calls.push({ target, data: encode(dyAbi, 'get_dy', [BigInt(j), BigInt(i), dxJ]) })
    }
    if (meta.underlying && meta.variant === 'stable') {
      const dx0 = probeAmount(state.balances[0])
      for (let k = 1; k < meta.underlying.length; k += 1) {
        calls.push({ target, data: encode(DY_I128, 'get_dy_underlying', [0n, BigInt(k), dx0]) })
      }
    }
    return calls
  },

  decodeQuotes(pool, state, results, tokens) {
    const meta = pool.meta as unknown as CurveMeta
    const spot: SpotQuote[] = []
    let cursor = 0
    for (const [i, j] of pairs(pool.tokens.length)) {
      const forward = decodeOrNull<bigint>(DY_U256, 'get_dy', results[cursor])
      const backward = decodeOrNull<bigint>(DY_U256, 'get_dy', results[cursor + 1])
      cursor += 2
      const di = decimalsOf(tokens, pool.tokens[i])
      const dj = decimalsOf(tokens, pool.tokens[j])
      const dxI = probeAmount(state.balances[i])
      const dxJ = probeAmount(state.balances[j])
      if (!forward || !backward || di === null || dj === null || dxI === 0n || dxJ === 0n) continue
      // Geometric mean of both directions cancels the swap fee: (p(1-f)) / ((1/p)(1-f)) = p^2.
      const outPerIn = toUnits(forward, dj) / toUnits(dxI, di)
      const inPerOut = toUnits(backward, di) / toUnits(dxJ, dj)
      if (outPerIn > 0 && inPerOut > 0)
        spot.push({ token: pool.tokens[i], quote: pool.tokens[j], price: Math.sqrt(outPerIn / inPerOut) })
    }
    if (meta.underlying && meta.variant === 'stable') {
      const fee = state.fee ?? 0
      const d0 = decimalsOf(tokens, meta.underlying[0])
      const dx0 = probeAmount(state.balances[0])
      for (let k = 1; k < meta.underlying.length; k += 1) {
        const out = decodeOrNull<bigint>(DY_I128, 'get_dy_underlying', results[cursor])
        cursor += 1
        const dk = decimalsOf(tokens, meta.underlying[k])
        if (!out || d0 === null || dk === null || dx0 === 0n) continue
        // One direction only: undo the fee instead of averaging.
        const price = toUnits(out, dk) / toUnits(dx0, d0) / (1 - fee)
        spot.push({ token: meta.underlying[0], quote: meta.underlying[k], price })
      }
    }
    return spot
  }
}

/** 0.1% of the pool balance: large enough to avoid rounding, small enough to stay near the marginal price. */
export function probeAmount(balance: bigint | null | undefined): bigint {
  if (!balance || balance <= 0n) return 0n
  return balance / 1000n
}

function pairs(n: number): Array<[number, number]> {
  const result: Array<[number, number]> = []
  for (let i = 0; i < n; i += 1) for (let j = i + 1; j < n; j += 1) result.push([i, j])
  return result
}

/**
 * Marks metapools: a pool whose last coin is another Curve pool's LP token
 * trades the base pool's coins through `exchange_underlying`.
 */
export function linkMetapools(pools: PoolRecord[]): PoolRecord[] {
  const byLp = new Map<string, PoolRecord>()
  for (const pool of pools) byLp.set(((pool.meta as unknown as CurveMeta).lpToken ?? pool.address).toLowerCase(), pool)
  const changed: PoolRecord[] = []
  for (const pool of pools) {
    const meta = pool.meta as unknown as CurveMeta
    if (pool.tokens.length !== 2) continue
    const base = byLp.get(pool.tokens[1])
    if (!base || base.poolId === pool.poolId) continue
    const underlying = [pool.tokens[0], ...base.tokens]
    if (meta.basePool === base.poolId && meta.underlying?.join() === underlying.join()) continue
    changed.push({ ...pool, meta: { ...pool.meta, basePool: base.poolId, underlying } })
  }
  return changed
}
