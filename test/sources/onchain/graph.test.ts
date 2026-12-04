import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../../src/http/errors'
import { graphKey, HistoricalGraphCache, resolveHistoricalGraph } from '../../../src/sources/onchain/graph'
import { type PricePlan, plannedAdapter } from '../../../src/sources/onchain/plan'
import type { RecursivePriceTarget, ResolvedPricePath } from '../../../src/sources/onchain/types'

const t = (n: number, block = 10): RecursivePriceTarget => ({
  chainId: 1,
  token: `0x${n.toString(16).padStart(40, '0')}`,
  timestamp: 1704067199,
  blockNumber: block
})
const price = (target: RecursivePriceTarget, priceUsd = 2): ResolvedPricePath => ({
  ...target,
  requestedTimestamp: target.timestamp,
  observedTimestamp: target.timestamp!,
  priceUsd,
  source: 'defillama',
  adapter: 'defillama',
  inputs: [],
  symbol: null,
  confidence: null,
  metadata: {}
})
const id = (target: RecursivePriceTarget) => parseInt(target.token, 16)
function fixture(edges: Record<number, number[]>, derive?: PricePlan['derive']) {
  const discover = vi.fn(async (target: RecursivePriceTarget) => {
    const children = edges[id(target)]
    return children
      ? {
          dependencies: children.map((n) => ({ target: t(n, target.blockNumber!), label: 'fixture child' })),
          metadata: { snapshot: target.blockNumber },
          evaluate: (inputs: ResolvedPricePath[]) => ({
            priceUsd: inputs.reduce((n, path) => n + path.priceUsd, 0),
            inputs: inputs.map((path) => ({ path })),
            metadata: {}
          }),
          derive
        }
      : null
  })
  return { discover, adapter: plannedAdapter('fixture', discover) }
}

describe('historical price graph', () => {
  it('stops probing adapters once an exclusive one matches', async () => {
    const { adapter } = fixture({ 1: [5] })
    const generic = fixture({})
    const result = await resolveHistoricalGraph({
      roots: [t(1)],
      market: async (target) => (id(target) === 5 ? price(target) : null),
      prefetch: async () => {},
      adapters: () => [{ ...adapter, exclusive: true }, generic.adapter]
    })
    expect(result.nodes[0].path?.priceUsd).toBe(2)
    expect(generic.discover).not.toHaveBeenCalled()
  })

  it('discovers every sibling despite a missing leaf and shares nested state across roots', async () => {
    const { adapter, discover } = fixture({ 1: [3, 4], 2: [3], 3: [5] })
    const frontiers: number[][] = []
    const result = await resolveHistoricalGraph({
      roots: [t(1), t(2)],
      market: async (target) => (id(target) === 5 ? price(target) : null),
      prefetch: async (targets) => {
        frontiers.push(targets.map(id))
      },
      adapters: () => [adapter]
    })
    expect(frontiers).toEqual([[1, 2], [3, 4], [5]])
    expect(discover.mock.calls.filter(([target]) => id(target) === 3)).toHaveLength(1)
    expect(result.nodes.find((n) => id(n.target) === 1)?.routes[0].dependencies).toHaveLength(2)
    expect(result.nodes.find((n) => id(n.target) === 1)?.path).toBeNull()
    expect(result.nodes.find((n) => id(n.target) === 2)?.path?.priceUsd).toBe(2)
    expect(result.nodes.find((n) => id(n.target) === 3)?.parents).toHaveLength(2)
  })
  it('keeps block contexts separate', async () => {
    const { adapter, discover } = fixture({ 1: [2] })
    const result = await resolveHistoricalGraph({
      roots: [t(1, 10), t(1, 20)],
      market: async (target) => (id(target) === 2 ? price(target, target.blockNumber!) : null),
      prefetch: async () => {},
      adapters: () => [adapter]
    })
    expect(result.nodes).toHaveLength(4)
    expect(discover).toHaveBeenCalledTimes(2)
    expect(result.nodes.slice(0, 2).map((n) => n.path?.priceUsd)).toEqual([10, 20])
  })
  it('reports cycles and budget/depth cutoffs without making them terminal misses', async () => {
    const { adapter } = fixture({ 1: [2], 2: [1] })
    const run = (extra = {}) =>
      resolveHistoricalGraph({
        roots: [t(1)],
        market: async () => null,
        prefetch: async () => {},
        adapters: () => [adapter],
        ...extra
      })
    expect((await run()).nodes[0].reason).toBe('cycle')
    expect((await run({ maxNodes: 1 })).nodes[0].reason).toBe('budget')
    expect((await run({ maxDepth: 1 })).nodes[0].reason).toBe('max-depth')
  })
  it('propagates failed acquisition separately from confirmed absent observations', async () => {
    const { adapter } = fixture({ 1: [2, 3] })
    const result = await resolveHistoricalGraph({
      roots: [t(1)],
      market: async (target) => {
        if (id(target) === 2) throw new ApiError('UNAVAILABLE', '429')
        return null
      },
      prefetch: async () => {},
      adapters: () => [adapter]
    })
    expect(result.nodes.find((n) => id(n.target) === 2)?.market).toBe('error')
    expect(result.nodes.find((n) => id(n.target) === 3)?.market).toBe('missing')
    expect(result.nodes[0].reason).toBe('retryable')
  })
  it('prefers the earlier adapter when its deeper inputs become available', async () => {
    const high = fixture({ 1: [2], 2: [3] }).adapter
    const low = plannedAdapter('fallback', async (target) =>
      id(target) === 1
        ? { dependencies: [], metadata: {}, evaluate: () => ({ priceUsd: 99, inputs: [], metadata: {} }) }
        : null
    )
    const result = await resolveHistoricalGraph({
      roots: [t(1)],
      market: async (target) => (id(target) === 3 ? price(target, 7) : null),
      prefetch: async () => {},
      adapters: () => [high, low]
    })
    expect(result.nodes[0].path?.priceUsd).toBe(7)
    expect(result.nodes[0].path?.adapter).toBe('fixture')
  })
  it('derives only around terminal misses', async () => {
    const derive = vi.fn(async (inputs: Array<ResolvedPricePath | null>) => ({
      priceUsd: 10 * inputs.filter(Boolean).length,
      inputs: [],
      metadata: {}
    }))
    const { adapter } = fixture({ 1: [2, 3], 4: [2, 5] }, derive)
    const result = await resolveHistoricalGraph({
      roots: [t(1), t(4)],
      market: async (target) => {
        if (id(target) === 5) throw new ApiError('UNAVAILABLE', '429')
        return id(target) === 2 ? price(target) : null
      },
      prefetch: async () => {},
      adapters: () => [adapter]
    })
    expect(result.nodes.find((n) => id(n.target) === 1)?.path?.priceUsd).toBe(10)
    expect(result.nodes.find((n) => id(n.target) === 4)?.path).toBeNull()
    expect(result.nodes.find((n) => id(n.target) === 4)?.reason).toBe('retryable')
    expect(derive).toHaveBeenCalledTimes(1)
  })
  it('records a null derivation as unsupported', async () => {
    const { adapter } = fixture({ 1: [2, 3] }, async () => null)
    const result = await resolveHistoricalGraph({
      roots: [t(1)],
      market: async (target) => (id(target) === 2 ? price(target) : null),
      prefetch: async () => {},
      adapters: () => [adapter]
    })
    expect(result.nodes[0].path).toBeNull()
    expect(result.nodes[0].routes[0].error?.reason).toBe('unsupported')
  })
  it('can resolve a cycle through an independent alternative without circular price evidence', async () => {
    const cyclic = fixture({ 1: [2], 2: [1] }).adapter
    const fallback = plannedAdapter('anchor', async (target) =>
      id(target) === 2
        ? { dependencies: [], metadata: {}, evaluate: () => ({ priceUsd: 3, inputs: [], metadata: {} }) }
        : null
    )
    const result = await resolveHistoricalGraph({
      roots: [t(1)],
      market: async () => null,
      prefetch: async () => {},
      adapters: () => [cyclic, fallback]
    })
    expect(result.nodes.find((n) => n.key === graphKey(t(1)))?.path?.priceUsd).toBe(3)
    expect(result.nodes.find((n) => n.key === graphKey(t(2)))?.path?.adapter).toBe('anchor')
  })
})

it('reuses dependency discoveries across graph batches and batches shared frontier leaves', async () => {
  const { adapter, discover } = fixture({ 1: [3, 4], 2: [3, 4], 3: [5], 4: [6] })
  const cache = new HistoricalGraphCache()
  const market = vi.fn(async (target: RecursivePriceTarget) => (id(target) >= 5 ? price(target) : null))
  const frontiers: number[][] = []
  const run = (root: number) =>
    resolveHistoricalGraph({
      roots: [t(root)],
      cache,
      market,
      adapters: () => [adapter],
      prefetch: async (targets) => {
        frontiers.push(targets.map(id))
      }
    })
  const first = await run(1)
  const second = await run(2)
  expect(first.nodes[0].path?.priceUsd).toBe(4)
  expect(second.nodes[0].path?.priceUsd).toBe(4)
  expect(discover.mock.calls.filter(([target]) => id(target) === 3)).toHaveLength(1)
  expect(discover.mock.calls.filter(([target]) => id(target) === 4)).toHaveLength(1)
  expect(market.mock.calls.filter(([target]) => id(target) === 5)).toHaveLength(1)
  expect(frontiers).toContainEqual([5, 6])
  expect(frontiers.filter((frontier) => frontier.includes(5))).toHaveLength(1)
})

it('never caches traversal cutoffs as a failed dependency', async () => {
  const { adapter, discover } = fixture({ 1: [2], 2: [3] })
  const cache = new HistoricalGraphCache()
  const options = {
    roots: [t(1)],
    cache,
    market: async (target: RecursivePriceTarget) => (id(target) === 3 ? price(target) : null),
    adapters: () => [adapter],
    prefetch: async () => {}
  }
  expect((await resolveHistoricalGraph({ ...options, maxDepth: 1 })).nodes[0].path).toBeNull()
  expect((await resolveHistoricalGraph({ ...options, maxDepth: 8 })).nodes[0].path?.priceUsd).toBe(2)
  expect(discover.mock.calls.filter(([target]) => id(target) === 1)).toHaveLength(1)
})

it('keeps cached dependencies separate by historical date, block and cancellation context', async () => {
  const { adapter, discover } = fixture({ 1: [] })
  const cache = new HistoricalGraphCache()
  for (const root of [
    t(1),
    { ...t(1), timestamp: t(1).timestamp! - 86400 },
    t(1, 20),
    { ...t(1), signal: new AbortController().signal }
  ]) {
    await resolveHistoricalGraph({
      roots: [root],
      cache,
      market: async () => null,
      prefetch: async () => {},
      adapters: () => [adapter]
    })
  }
  expect(discover).toHaveBeenCalledTimes(4)
})

it('retries rejected plan discovery rather than preserving a transient missing leaf', async () => {
  const cache = new HistoricalGraphCache()
  const discover = vi
    .fn()
    .mockRejectedValueOnce(new ApiError('UNAVAILABLE', '503'))
    .mockResolvedValue({
      dependencies: [],
      metadata: {},
      evaluate: () => ({ priceUsd: 7, inputs: [], metadata: {} })
    })
  const adapter = plannedAdapter('recovering', discover)
  const run = () =>
    resolveHistoricalGraph({
      roots: [t(1)],
      cache,
      market: async () => null,
      prefetch: async () => {},
      adapters: () => [adapter]
    })
  expect((await run()).nodes[0].reason).toBe('retryable')
  expect((await run()).nodes[0].path?.priceUsd).toBe(7)
  expect(discover).toHaveBeenCalledTimes(2)
})

it('reuses successful derived inputs while rebuilding complete dependency evidence', async () => {
  const derive = vi.fn(async () => ({ priceUsd: 9, inputs: [], metadata: {} }))
  const { adapter, discover } = fixture({ 1: [2, 3] }, derive)
  const cache = new HistoricalGraphCache()
  const run = () =>
    resolveHistoricalGraph({
      roots: [t(1)],
      cache,
      market: async (target: RecursivePriceTarget) => (id(target) === 2 ? price(target) : null),
      prefetch: async () => {},
      adapters: () => [adapter]
    })
  await run()
  const again = await run()
  expect(again.nodes[0].path?.priceUsd).toBe(9)
  expect(again.nodes).toHaveLength(3)
  expect(again.nodes[0].routes[0].dependencies).toHaveLength(2)
  expect(derive).toHaveBeenCalledTimes(1)
  expect(discover.mock.calls.filter(([target]) => id(target) === 1)).toHaveLength(1)
})
