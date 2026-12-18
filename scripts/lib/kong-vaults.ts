import type { KongVaultListItem } from '../../src/types'
import { chainIdToName, normalizeTokenAddress } from '../../src/utils'
import { INDEXED_CHAIN_IDS } from '../../src/utils/chains'

export const KONG_URL = 'https://kong.yearn.fi/api/rest/list/vaults?origin=yearn'

export interface NormalizedVault {
  chain: string
  chainId: number
  vaultToken: `0x${string}`
  underlyingToken: `0x${string}`
  symbol: string | null
  apiVersion: string | null
  decimals: number
  isRetired: boolean
  isHidden: boolean
  tvl: number
  /** Unix time the vault was deployed, when Kong reports it. */
  inceptTime: number | null
}

export async function fetchYearnVaults(): Promise<NormalizedVault[]> {
  const response = await fetch(KONG_URL, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) {
    throw new Error(`Failed to fetch Kong vault list: ${response.status}`)
  }

  const payload: unknown = await response.json()
  if (!Array.isArray(payload)) throw new Error('Unexpected Kong vault list payload: expected an array')
  const json = payload as KongVaultListItem[]
  const vaults: NormalizedVault[] = []

  for (const item of json) {
    const chain =
      item && typeof item.chainId === 'number' && INDEXED_CHAIN_IDS.has(item.chainId)
        ? chainIdToName(item.chainId)
        : undefined
    if (!chain || !item.address || !item.asset?.address || typeof item.decimals !== 'number') {
      continue
    }

    try {
      vaults.push({
        chain,
        chainId: item.chainId,
        vaultToken: normalizeTokenAddress(item.address),
        underlyingToken: normalizeTokenAddress(item.asset.address),
        symbol: item.symbol,
        apiVersion: item.apiVersion,
        decimals: item.decimals,
        isRetired: item.isRetired === true,
        isHidden: item.isHidden === true,
        tvl: item.tvl ?? 0,
        inceptTime:
          typeof item.inceptTime === 'number' && Number.isSafeInteger(item.inceptTime) && item.inceptTime > 0
            ? item.inceptTime
            : null
      })
    } catch (error) {
      console.warn(`skip:kong-vault ${item.chainId}:${item.address}`, error)
    }
  }

  return vaults
}
