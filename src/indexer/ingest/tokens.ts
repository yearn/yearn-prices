import { type Hex, hexToString } from 'viem'
import type { IndexerChainConfig } from '../config'
import type { IndexerStore } from '../db/store'
import type { TokenInfo } from '../dex/types'
import { ERC20_ABI, ERC20_BYTES32_ABI } from '../dex/uniswap-v3'
import type { IndexerRpc } from '../rpc/client'
import { decodeOrNull, encode, multicall } from '../rpc/multicall'

function decodeSymbol(data: Hex | null): string | null {
  const text = decodeOrNull<string>(ERC20_ABI, 'symbol', data)
  if (text !== null) return text.replace(/\0/g, '').slice(0, 64) || null
  const raw = decodeOrNull<Hex>(ERC20_BYTES32_ABI, 'symbol', data)
  if (raw) {
    try {
      return hexToString(raw, { size: 32 }).replace(/\0/g, '').slice(0, 64) || null
    } catch {
      return null
    }
  }
  return null
}

/**
 * Returns metadata for `addresses`, reading `decimals()`/`symbol()` with
 * Multicall for tokens not yet stored. Read at `block` (the close block that
 * needs them), so a token that later self-destructs still resolves.
 */
export async function ensureTokens(
  rpc: IndexerRpc,
  store: IndexerStore,
  chain: IndexerChainConfig,
  addresses: Iterable<string>,
  block: number,
  cache: Map<string, TokenInfo>
): Promise<Map<string, TokenInfo>> {
  const wanted = [...new Set(addresses)]
  const unknown = wanted.filter((address) => !cache.has(address))
  if (unknown.length) {
    const stored = await store.tokens(chain.chainId, unknown)
    for (const [address, info] of stored) cache.set(address, info)
  }
  const missing = wanted.filter((address) => !cache.has(address))
  if (missing.length) {
    const results = await multicall(
      rpc,
      chain.multicall,
      missing.flatMap((address) => [
        { target: address as Hex, data: encode(ERC20_ABI, 'decimals') },
        { target: address as Hex, data: encode(ERC20_ABI, 'symbol') }
      ]),
      block
    )
    const fresh: TokenInfo[] = missing.map((address, index) => {
      const decimals = decodeOrNull<number>(ERC20_ABI, 'decimals', results[index * 2])
      return {
        address,
        decimals: decimals !== null && Number(decimals) <= 36 ? Number(decimals) : null,
        symbol: decodeSymbol(results[index * 2 + 1])
      }
    })
    // A token whose decimals() failed at this block may exist later; only persist successes.
    await store.upsertTokens(
      chain.chainId,
      fresh.filter((token) => token.decimals !== null)
    )
    for (const token of fresh) cache.set(token.address, token)
  }
  return new Map(wanted.map((address) => [address, cache.get(address) as TokenInfo]))
}
