import { afterEach, expect, it, vi } from 'vitest'
import { fetchYearnVaults } from '../../scripts/lib/kong-vaults'

afterEach(() => vi.unstubAllGlobals())

it('returns vaults only on indexed chains', async () => {
  const item = (chainId: number) => ({
    chainId,
    address: '0x0000000000000000000000000000000000000001',
    asset: { address: '0x0000000000000000000000000000000000000002' },
    decimals: 18
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json([1, 10, 100, 137, 146, 4663, 8453, 42161, 80094].map(item)))
  )

  const vaults = await fetchYearnVaults()

  expect(vaults.map((vault) => vault.chainId)).toEqual([1, 10, 4663, 8453, 42161])
})
