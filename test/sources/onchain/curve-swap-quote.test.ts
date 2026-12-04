import type { PublicClient } from 'viem'
import { describe, expect, it } from 'vitest'
import { curveSwapQuoteAdapter } from '../../../src/sources/onchain/adapters/curve-swap-quote'
import { BLOCK_NUMBER, fakeClient, priceWith } from './helpers'

const SBTC = '0xfe18be6b3bd88a2d2a7f928d00292e7a9963cfc6'
const RENBTC = '0xeb4c2781e4eba804ce9a9803c67d0893436bb27d'
const WBTC = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'
const POOL = '0x7fc77b5c7614e1533320ea6ddc2eb61fa00a9714'

/** `dy` and `hourEarlier` are the WBTC sats paid for 0.01 sBTC. */
function price(token: string, { dy = 50_000n, hourEarlier = dy, wbtc = 5n * 10n ** 8n } = {}) {
  const client = fakeClient({
    [POOL]: { coins: [RENBTC, WBTC, SBTC], balances: [0n, wbtc, 0n] },
    [WBTC]: { decimals: 8 },
    [SBTC]: { decimals: 18 }
  })
  const readContract = client.readContract as (call: { functionName: string; blockNumber?: bigint }) => Promise<unknown>
  const withQuotes = {
    ...client,
    readContract: async (call: { functionName: string; blockNumber?: bigint }) =>
      call.functionName === 'get_dy' ? (call.blockNumber === BLOCK_NUMBER ? dy : hourEarlier) : readContract(call)
  } as unknown as PublicClient
  return priceWith(curveSwapQuoteAdapter({ clientForChain: () => withQuotes }), { [WBTC]: 60_000 }, token)
}

describe('curveSwapQuoteAdapter', () => {
  it('prices depegged sBTC from its WBTC quote, not from the BTC price', async () => {
    const result = await price(SBTC)

    expect(result.path?.priceUsd).toBeCloseTo(3_000)
    expect(result.path?.inputs[0].token.toLowerCase()).toBe(WBTC)
  })

  it('rejects a quote that moved within the last hour', async () => {
    const result = await price(SBTC, { hourEarlier: 40_000n })

    expect(result.path).toBeNull()
    expect(result.failure?.reason).toBe('invalid')
  })

  it('rejects a pool below the quote liquidity floor', async () => {
    const result = await price(SBTC, { wbtc: 3n * 10n ** 7n })

    expect(result.path).toBeNull()
    expect(result.failure?.reason).toBe('invalid')
  })

  it('ignores tokens outside the allowlist', async () => {
    const result = await price(RENBTC)

    expect(result.path).toBeNull()
    expect(result.failure?.reason).toBe('unsupported')
  })
})
