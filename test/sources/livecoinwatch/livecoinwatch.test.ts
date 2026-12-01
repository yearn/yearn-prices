import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SharedCooldownRateLimiter } from '../../../src/clients/http-client'
import { LiveCoinWatchClient, msUntilUtcMidnight } from '../../../src/clients/livecoinwatch'
import {
  clearLiveCoinWatchLookups,
  createLiveCoinWatchHistoricalSource,
  createLiveCoinWatchSpotSource,
  createOptionalLiveCoinWatchHistoricalSource,
  createOptionalLiveCoinWatchSpotSource,
  LIVECOINWATCH_MAX_OBSERVATION_AGE_SECONDS
} from '../../../src/sources/livecoinwatch'
import type { Env } from '../../../src/types'

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'
const YFI = '0x0bc529c00c6401aef6d220be8c6ea1667f6ad93e'
const KEY = 'lcw-test-key'

function response(status: number, body?: unknown, headers?: Record<string, string>) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body
  } as unknown as Response
}

function client(rateLimiter = new SharedCooldownRateLimiter(100, 1_000, 0)) {
  return new LiveCoinWatchClient(KEY, rateLimiter)
}

function requestOf(call: unknown[]) {
  const [url, init] = call as [string, RequestInit]
  return {
    url,
    method: init.method,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(String(init.body)) as Record<string, unknown>
  }
}

describe('LiveCoinWatch sources', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    clearLiveCoinWatchLookups()
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('spot', () => {
    it('posts a contract lookup and maps the USD rate', async () => {
      fetchMock.mockResolvedValue(response(200, { code: 'ETH', rate: 3012.5 }))
      const before = Math.floor(Date.now() / 1000)

      const price = await createLiveCoinWatchSpotSource(KEY, client()).getSpotPrice(1, WETH)

      expect(price).toMatchObject({ price: 3012.5, symbol: null, confidence: null })
      expect(price?.timestamp).toBeGreaterThanOrEqual(before)
      const request = requestOf(fetchMock.mock.calls[0])
      expect(request.url).toBe('https://api.livecoinwatch.com/coins/contract')
      expect(request.method).toBe('POST')
      expect(request.headers['x-api-key']).toBe(KEY)
      expect(request.body).toEqual({ currency: 'USD', platform: 'ETH', address: WETH.toLowerCase(), meta: false })
    })

    it('maps chain ids to LiveCoinWatch platforms', async () => {
      fetchMock.mockResolvedValue(response(200, { code: 'USDC', rate: 1 }))
      const source = createLiveCoinWatchSpotSource(KEY, client())

      await source.getSpotPrice(8453, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913')
      await source.getSpotPrice(42161, '0xaf88d065e77c8cc2239327c5edb3a432268e5831')

      expect(fetchMock.mock.calls.map((call) => requestOf(call).body.platform)).toEqual(['BASE', 'ARBI'])
    })

    it('skips unsupported chains without a request', async () => {
      const source = createLiveCoinWatchSpotSource(KEY, client())

      expect(source.supports(1)).toBe(true)
      expect(source.supports(80094)).toBe(true)
      expect(source.supports(747474)).toBe(false)
      expect(source.supports(56)).toBe(false)
      await expect(source.getSpotPrice(747474, WETH)).resolves.toBeNull()
      await expect(source.getSpotPrice(1, 'not-an-address')).resolves.toBeNull()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('returns null for an unlisted contract and caches the miss', async () => {
      fetchMock.mockResolvedValue(response(404, { error: { code: 404 } }))
      const source = createLiveCoinWatchSpotSource(KEY, client())

      await expect(source.getSpotPrice(1, YFI)).resolves.toBeNull()
      await expect(source.getSpotPrice(1, YFI)).resolves.toBeNull()

      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('treats the live 400 "unknown coin address" answer as a cached miss', async () => {
      // Exact payload LiveCoinWatch returns for an unlisted contract.
      fetchMock.mockResolvedValue(
        response(400, {
          error: { code: 400, status: 'Bad request', description: 'Unknown or inactive coin address.' }
        })
      )
      const spot = createLiveCoinWatchSpotSource(KEY, client())
      const historical = createLiveCoinWatchHistoricalSource(KEY, client())

      await expect(spot.getSpotPrice(1, YFI)).resolves.toBeNull()
      await expect(spot.getSpotPrice(1, YFI)).resolves.toBeNull()
      await expect(historical.getHistoricalPrice(1, YFI, 1_735_689_599)).resolves.toBeNull()

      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('does not cache an unknown-platform 400 as a token miss', async () => {
      fetchMock.mockResolvedValue(
        response(400, { error: { code: 400, status: 'Bad request', description: 'Unknown platform code.' } })
      )
      const source = createLiveCoinWatchSpotSource(KEY, client())

      await expect(source.getSpotPrice(1, YFI)).rejects.toMatchObject({ code: 'INTERNAL_ERROR', responseStatus: 400 })
      await expect(source.getSpotPrice(1, YFI)).rejects.toMatchObject({ responseStatus: 400 })

      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('does not cache a 400 with an unreadable body as a token miss', async () => {
      fetchMock.mockResolvedValue({
        ok: false,
        status: 400,
        headers: new Headers(),
        json: async () => {
          throw new SyntaxError('bad json')
        }
      } as unknown as Response)
      const source = createLiveCoinWatchSpotSource(KEY, client())

      await expect(source.getSpotPrice(1, YFI)).rejects.toMatchObject({ responseStatus: 400 })
      await expect(source.getSpotPrice(1, YFI)).rejects.toMatchObject({ responseStatus: 400 })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('sends one lowercase address for any input casing', async () => {
      // LiveCoinWatch matches contracts case-insensitively (checked live), so a
      // checksummed and a lowercase request for WETH share one cache entry.
      fetchMock.mockResolvedValue(response(200, { code: 'ETH', rate: 1693 }))
      const source = createLiveCoinWatchSpotSource(KEY, client())

      await source.getSpotPrice(1, WETH)
      await source.getSpotPrice(1, WETH.toLowerCase())

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(requestOf(fetchMock.mock.calls[0]).body.address).toBe('0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2')
    })

    it('returns null for a missing or non-positive rate', async () => {
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI', rate: null }))
      await expect(createLiveCoinWatchSpotSource(KEY, client()).getSpotPrice(1, YFI)).resolves.toBeNull()

      clearLiveCoinWatchLookups()
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI', rate: 0 }))
      await expect(createLiveCoinWatchSpotSource(KEY, client()).getSpotPrice(1, YFI)).resolves.toBeNull()
    })

    it('reuses a fresh rate instead of spending another credit', async () => {
      fetchMock.mockResolvedValue(response(200, { code: 'YFI', rate: 5000 }))
      const source = createLiveCoinWatchSpotSource(KEY, client())

      await source.getSpotPrice(1, YFI)
      await source.getSpotPrice(1, YFI.toUpperCase().replace('0X', '0x'))

      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('treats a 429 as a retryable failure, closes the shared gate, and does not retry', async () => {
      const limiter = new SharedCooldownRateLimiter(100, 1_000, 0)
      fetchMock.mockResolvedValue(response(429, { error: { code: 429 } }))
      const source = createLiveCoinWatchSpotSource(KEY, client(limiter))

      await expect(source.getSpotPrice(1, YFI)).rejects.toMatchObject({ code: 'INTERNAL_ERROR', responseStatus: 429 })
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // While cooling down the source fails fast with UNAVAILABLE and sends nothing.
      await expect(source.getSpotPrice(1, WETH)).rejects.toMatchObject({ code: 'UNAVAILABLE' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('does not cache a failed lookup as a miss', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('socket closed'))
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI', rate: 5000 }))
      const source = createLiveCoinWatchSpotSource(KEY, client())

      await expect(source.getSpotPrice(1, YFI)).rejects.toThrow()
      await expect(source.getSpotPrice(1, YFI)).resolves.toMatchObject({ price: 5000 })
    })

    it('never puts the API key in a thrown error', async () => {
      fetchMock.mockResolvedValue(response(401, { error: { code: 401 } }))

      const error = await createLiveCoinWatchSpotSource(KEY, client())
        .getSpotPrice(1, YFI)
        .catch((e: unknown) => e)

      expect(String((error as Error).message)).not.toContain(KEY)
    })
  })

  describe('historical', () => {
    const target = 1_735_689_599 // 2024-12-31T23:59:59Z

    it('resolves the coin code, then returns the latest point at or before the target', async () => {
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI', rate: 5000 }))
      fetchMock.mockResolvedValueOnce(
        response(200, {
          code: 'YFI',
          history: [
            { date: (target - 600) * 1000, rate: 8800 },
            { date: (target - 300) * 1000, rate: 8810 },
            { date: (target + 300) * 1000, rate: 9999 }
          ]
        })
      )

      const price = await createLiveCoinWatchHistoricalSource(KEY, client()).getHistoricalPrice(1, YFI, target)

      // The observation keeps LiveCoinWatch's own point time, not the target.
      expect(price).toEqual({ price: 8810, timestamp: target - 300, symbol: null, confidence: null })
      const history = requestOf(fetchMock.mock.calls[1])
      expect(history.url).toBe('https://api.livecoinwatch.com/coins/single/history')
      expect(history.body).toEqual({
        currency: 'USD',
        code: 'YFI',
        start: (target - LIVECOINWATCH_MAX_OBSERVATION_AGE_SECONDS) * 1000,
        end: target * 1000,
        meta: false
      })
    })

    it('returns null when the window has no usable point', async () => {
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI', rate: 5000 }))
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI', history: [{ date: target * 1000, rate: 0 }] }))

      await expect(
        createLiveCoinWatchHistoricalSource(KEY, client()).getHistoricalPrice(1, YFI, target)
      ).resolves.toBeNull()
    })

    it('treats a malformed history payload as retryable, not missing', async () => {
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI', rate: 5000 }))
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI' }))

      await expect(
        createLiveCoinWatchHistoricalSource(KEY, client()).getHistoricalPrice(1, YFI, target)
      ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })

    it('reuses the cached coin code and history', async () => {
      fetchMock.mockResolvedValueOnce(response(200, { code: 'YFI', rate: 5000 }))
      fetchMock.mockResolvedValue(response(200, { code: 'YFI', history: [{ date: target * 1000, rate: 8800 }] }))
      const source = createLiveCoinWatchHistoricalSource(KEY, client())

      await source.getHistoricalPrice(1, YFI, target)
      await source.getHistoricalPrice(1, YFI, target)
      await source.getHistoricalPrice(1, YFI, target - 86_400)

      expect(fetchMock.mock.calls.map((call) => requestOf(call).url.split('/').slice(3).join('/'))).toEqual([
        'coins/contract',
        'coins/single/history',
        'coins/single/history'
      ])
    })

    it('skips unlisted contracts, unsupported chains and future targets without history calls', async () => {
      fetchMock.mockResolvedValue(response(404))
      const source = createLiveCoinWatchHistoricalSource(KEY, client())

      await expect(source.getHistoricalPrice(747474, YFI, target)).resolves.toBeNull()
      await expect(source.getHistoricalPrice(1, YFI, Math.floor(Date.now() / 1000) + 3_600)).resolves.toBeNull()
      expect(fetchMock).not.toHaveBeenCalled()

      await expect(source.getHistoricalPrice(1, YFI, target)).resolves.toBeNull()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('configuration', () => {
    it('is off without an API key', () => {
      expect(createOptionalLiveCoinWatchSpotSource({} as Env)).toBeUndefined()
      expect(createOptionalLiveCoinWatchHistoricalSource({ LIVECOINWATCH_API_KEY: '  ' } as Env)).toBeUndefined()
      expect(createOptionalLiveCoinWatchSpotSource({ LIVECOINWATCH_API_KEY: KEY } as Env)?.name).toBe('livecoinwatch')
    })

    it('cools down until the UTC credit reset', () => {
      expect(msUntilUtcMidnight(Date.UTC(2026, 11, 1, 23, 30))).toBe(30 * 60 * 1000)
      expect(msUntilUtcMidnight(Date.UTC(2026, 11, 1, 0, 0))).toBe(24 * 60 * 60 * 1000)
    })
  })
})
