import { expect, it, vi } from 'vitest'
import { storedHistoricalPrices } from '../../scripts/lib/stored-historical-prices'
import { driverQuery } from '../helpers/drizzle-driver'

it('shares exact stored prices across block contexts and marks observation provenance unknown', async () => {
  const timestamp = 1704067199
  const token = '0x1111111111111111111111111111111111111111'
  const query = driverQuery(
    vi.fn(async () => ({
      rows: [
        {
          chain: 'ethereum',
          token,
          timestamp: new Date(timestamp * 1000),
          price: '2',
          symbol: 'T',
          confidence: null,
          source: 'curve'
        }
      ]
    }))
  )
  const prices = storedHistoricalPrices({ query } as never)
  await prices.prefetch([
    { chainId: 1, token, timestamp },
    { chainId: 1, token, timestamp, blockNumber: 100 }
  ])
  expect(query).toHaveBeenCalledTimes(1)
  expect(prices.get({ chainId: 1, token, timestamp, blockNumber: 101 })).toMatchObject({
    priceUsd: 2,
    adapter: 'stored-historical',
    metadata: { providerObservationTimestamp: null, storedTimestamp: timestamp }
  })
  await prices.prefetch([{ chainId: 1, token, timestamp }])
  expect(query).toHaveBeenCalledTimes(1)
})
it('leaves a token with only a retired-source row to the current sources', async () => {
  const timestamp = 1704067199
  const token = '0x1111111111111111111111111111111111111111'
  const row = { chain: 'ethereum', token, timestamp: new Date(timestamp * 1000), price: '2', symbol: 'T' }
  const prices = storedHistoricalPrices({
    query: driverQuery(async () => ({ rows: [{ ...row, confidence: null, source: 'binance' }] }))
  } as never)
  await prices.prefetch([{ chainId: 1, token, timestamp }])
  expect(prices.get({ chainId: 1, token, timestamp })).toBeNull()
})
it('does not turn a database failure into a missing-price cache entry', async () => {
  const prices = storedHistoricalPrices({
    query: driverQuery(async () => {
      throw new Error('unavailable')
    })
  } as never)
  await expect(
    prices.prefetch([{ chainId: 1, token: '0x1111111111111111111111111111111111111111', timestamp: 1704067199 }])
  ).rejects.toMatchObject({ cause: expect.objectContaining({ message: 'unavailable' }) })
})
