import { describe, expect, it } from 'vitest'
import { DexIndexerHistoricalSource, type DexIndexerReader } from '../../../src/sources/dex-indexer'

const EOD = 1_764_547_199 // 2025-11-30T23:59:59Z
const reader = {
  async close(chainId: number, token: string, eod: number) {
    if (chainId !== 1 || eod !== EOD) return undefined
    if (token === '0xaaaa') return { price: 2.5, confidence: 0.8, symbol: 'AAA', block: 23_000_000 }
    if (token === '0xbbbb') return { price: 1.1, confidence: 0.3, symbol: 'BBB', block: 23_000_000 }
    return undefined
  }
} as unknown as DexIndexerReader

describe('DexIndexerHistoricalSource', () => {
  const source = new DexIndexerHistoricalSource(reader, { chains: new Set([1, 8453]), minConfidence: 0.5 })

  it('returns a close above the confidence threshold with its block evidence', async () => {
    expect(await source.getHistoricalPrice(1, '0xaaaa', EOD)).toEqual({
      price: 2.5,
      timestamp: EOD,
      symbol: 'AAA',
      confidence: 0.8,
      evidence: { blockNumber: 23_000_000, blockTimestamp: EOD, observationEndpoint: 'dex.daily_prices' }
    })
  })

  it('declines low-confidence closes, unknown tokens and non-close timestamps', async () => {
    expect(await source.getHistoricalPrice(1, '0xbbbb', EOD)).toBeNull()
    expect(await source.getHistoricalPrice(1, '0xcccc', EOD)).toBeNull()
    expect(await source.getHistoricalPrice(1, '0xaaaa', EOD - 3600)).toBeNull()
  })

  it('supports only indexed chains and has its own source name', () => {
    expect(source.name).toBe('dex-indexer')
    expect(source.supports(8453)).toBe(true)
    expect(source.supports(250)).toBe(false)
  })
})
