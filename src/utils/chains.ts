import { getAddress } from 'viem'
import { ApiError } from '../http/errors'
import type { ParsedTokenKey } from '../types'

export const CHAIN_ID_TO_NAME = {
  1: 'ethereum',
  10: 'optimism',
  100: 'gnosis',
  137: 'polygon',
  146: 'sonic',
  250: 'fantom',
  8453: 'base',
  42161: 'arbitrum',
  80094: 'berachain',
  747474: 'katana',
  4663: 'robinhood',
  999: 'hyperliquid'
} as const

export const INDEXED_CHAIN_IDS: ReadonlySet<number> = new Set([1, 10, 8453, 42161, 4663])

export const INDEXED_CHAIN_ID_TO_NAME: Record<string, string> = Object.fromEntries(
  Object.entries(CHAIN_ID_TO_NAME).filter(([id]) => INDEXED_CHAIN_IDS.has(Number(id)))
)

export const SUPPORTED_CHAIN_NAMES: ReadonlySet<string> = new Set(Object.values(CHAIN_ID_TO_NAME))

export const CHAIN_NAME_TO_ID: Record<string, number> = Object.fromEntries(
  Object.entries(CHAIN_ID_TO_NAME).map(([id, name]) => [name, Number(id)])
)

const TOKEN_ADDRESS_PATTERN = /^0x[a-fA-F0-9]{40}$/

export function chainIdToName(chainId: number): string | undefined {
  return CHAIN_ID_TO_NAME[chainId as keyof typeof CHAIN_ID_TO_NAME]
}

export function chainNameToId(chain: string): number | undefined {
  return CHAIN_NAME_TO_ID[chain.toLowerCase()]
}

export function normalizeTokenAddress(token: string): `0x${string}` {
  if (!TOKEN_ADDRESS_PATTERN.test(token)) {
    throw new ApiError('INVALID_INPUT', `Unsupported token address: ${token}`)
  }

  return getAddress(token)
}

export function parseTokenKey(tokenKey: string): ParsedTokenKey {
  const separatorIndex = tokenKey.indexOf(':')
  if (separatorIndex <= 0 || separatorIndex === tokenKey.length - 1) {
    throw new ApiError('INVALID_INPUT', `Invalid token key: ${tokenKey}`)
  }

  const chain = tokenKey.slice(0, separatorIndex).toLowerCase()
  const token = normalizeTokenAddress(tokenKey.slice(separatorIndex + 1))
  if (!SUPPORTED_CHAIN_NAMES.has(chain)) {
    throw new ApiError('INVALID_INPUT', `Unsupported chain: ${chain}`)
  }

  return { chain, token, tokenKey: `${chain}:${token}` }
}

export function normalizeTokenKey(chain: string, token: string): string {
  return `${chain.toLowerCase()}:${normalizeTokenAddress(token)}`
}
