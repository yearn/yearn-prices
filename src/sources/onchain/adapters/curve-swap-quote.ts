import type { Address } from 'viem'
import {
  blockEvidence,
  childTarget,
  contractContext,
  maybe,
  type OnchainAdapterOptions,
  rawState,
  recursiveInput,
  tokenDecimals
} from '../context'
import { InvalidPricingError } from '../errors'
import { scaledRaw } from '../math'
import { type PlannedPriceAdapter, plannedAdapter } from '../plan'
import { coinIntAbi, getDyIntAbi } from './curve'
import { MIN_QUOTE_LIQUIDITY_USD } from './curve-oracle'

/** About one hour of Ethereum blocks. */
const SETTLED_BLOCKS = 300n
const MAX_HOUR_MOVE = 0.05

/**
 * Reviewed pools without a `price_oracle`, whose swap quote prices a token when
 * no market source has it. These are the oldest Curve pools, which take int128
 * coin indexes.
 */
const CURVE_QUOTE_POOLS: Readonly<
  Record<number, Readonly<Record<string, { pool: Address; tokenIndex: bigint; quoteIndex: bigint }>>>
> = {
  1: {
    // sBTC in renBTC/WBTC/sBTC, quoted in WBTC. sBTC lost its BTC peg in 2024,
    // so it is never priced as BTC.
    '0xfe18be6b3bd88a2d2a7f928d00292e7a9963cfc6': {
      pool: '0x7fC77b5c7614E1533320Ea6DDc2Eb61fa00A9714',
      tokenIndex: 2n,
      quoteIndex: 1n
    }
  }
}

export function curveSwapQuoteAdapter(options: OnchainAdapterOptions): PlannedPriceAdapter {
  const adapter = plannedAdapter('curve-swap-quote', async (target) => {
    const reviewed = CURVE_QUOTE_POOLS[target.chainId]?.[target.token.toLowerCase()]
    if (!reviewed) return null
    const { pool, tokenIndex, quoteIndex } = reviewed
    const state = await contractContext(target, options)
    const { client, blockNumber } = state

    const [token, quote] = await Promise.all(
      [tokenIndex, quoteIndex].map((index) =>
        maybe(() =>
          client.readContract({ address: pool, abi: coinIntAbi, functionName: 'coins', args: [index], blockNumber })
        )
      )
    )
    if (!token || !quote) return null
    if (token.toLowerCase() !== target.token.toLowerCase()) {
      throw new InvalidPricingError(`Curve quote pool ${pool} does not hold the token`)
    }
    const [decimals, quoteDecimals] = await Promise.all([
      tokenDecimals(client, token, blockNumber),
      tokenDecimals(client, quote, blockNumber)
    ])

    // A hundredth of a token reads the marginal price; a whole one would move a thin pool.
    const dxRaw = 10n ** BigInt(decimals - 2)
    const quoteAt = (block: bigint) =>
      maybe(() =>
        client.readContract({
          address: pool,
          abi: getDyIntAbi,
          functionName: 'get_dy',
          args: [tokenIndex, quoteIndex, dxRaw],
          blockNumber: block
        })
      )
    const [dyRaw, hourEarlierDyRaw, quoteBalanceRaw] = await Promise.all([
      quoteAt(blockNumber),
      quoteAt(blockNumber - SETTLED_BLOCKS),
      maybe(() =>
        client.readContract({
          address: pool,
          abi: coinIntAbi,
          functionName: 'balances',
          args: [quoteIndex],
          blockNumber
        })
      )
    ])
    if (!dyRaw || !hourEarlierDyRaw || quoteBalanceRaw == null) {
      throw new InvalidPricingError(`Curve quote pool ${pool} has no usable swap quote`)
    }
    // The quote has no averaging, so a single trade near the block can set it.
    const hourMove = Math.abs(Number(dyRaw) / Number(hourEarlierDyRaw) - 1)
    if (hourMove > MAX_HOUR_MOVE) {
      throw new InvalidPricingError(`Curve quote pool ${pool} moved ${(hourMove * 100).toFixed(1)}% within an hour`)
    }
    const tokenInQuote = scaledRaw(dyRaw, quoteDecimals) / scaledRaw(dxRaw, decimals)

    const conversion = {
      ...blockEvidence(state, target),
      method: 'get_dy(int128,int128,uint256)',
      pool,
      quote,
      dxRaw: rawState(dxRaw),
      dyRaw: rawState(dyRaw),
      hourEarlierDyRaw: rawState(hourEarlierDyRaw),
      tokenInQuote,
      quoteBalanceRaw: rawState(quoteBalanceRaw),
      quoteDecimals
    }
    return {
      dependencies: [{ target: childTarget(target, quote, state.numericBlockNumber), label: 'Curve swap quote coin' }],
      metadata: conversion,
      evaluate([input]) {
        const liquidityUsd = scaledRaw(quoteBalanceRaw, quoteDecimals) * input.priceUsd
        if (liquidityUsd < MIN_QUOTE_LIQUIDITY_USD) {
          throw new InvalidPricingError(
            `Curve quote pool ${pool} holds $${Math.round(liquidityUsd)} of the quote coin, below $${MIN_QUOTE_LIQUIDITY_USD}`
          )
        }
        return {
          priceUsd: tokenInQuote * input.priceUsd,
          blockNumber: state.numericBlockNumber,
          inputs: [recursiveInput(input, conversion)],
          metadata: { ...conversion, liquidityUsd }
        }
      }
    }
  })
  return { ...adapter, exclusive: true }
}
