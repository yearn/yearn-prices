import type { OnchainAdapterOptions } from '../context'
import type { PlannedPriceAdapter } from '../plan'
import { aaveAdapter } from './aave'
import { balancerAdapter } from './balancer'
import { beetsBarAdapter } from './beets-bar'
import { compoundAdapter } from './compound'
import { compoundV3WrapperAdapter } from './compound-v3-wrapper'
import { curveAdapter } from './curve'
import { curveOracleAdapter } from './curve-oracle'
import { curveSwapQuoteAdapter } from './curve-swap-quote'
import { erc4626Adapter } from './erc4626'
import { gammaAdapter } from './gamma'
import { nativeShareAdapter } from './native-share'
import { pairAdapter } from './pair'
import { DEFAULT_PENDLE_TWAP_SECONDS, pendleAdapter } from './pendle'
import { reserveRTokenAdapter } from './reserve-rtoken'
import { wstEthAdapter } from './wsteth'
import { yearnShareAdapter } from './yearn-share'
import { yip88LiquidLockerAdapter } from './yip88-liquid-locker'

/**
 * Adapters in the order the engine tries them: the most specific token
 * allowlists first, generic interface probes last.
 */
export function createOnchainPriceAdapters(options: OnchainAdapterOptions): PlannedPriceAdapter[] {
  return [
    yip88LiquidLockerAdapter(options),
    curveOracleAdapter(options),
    curveSwapQuoteAdapter(options),
    gammaAdapter(options),
    nativeShareAdapter(options),
    compoundV3WrapperAdapter(options),
    reserveRTokenAdapter(options),
    beetsBarAdapter(options),
    erc4626Adapter(options),
    yearnShareAdapter(options),
    compoundAdapter(options),
    aaveAdapter(options),
    wstEthAdapter(options),
    pairAdapter(options),
    balancerAdapter(options),
    pendleAdapter(options, options.pendleTwapSeconds ?? DEFAULT_PENDLE_TWAP_SECONDS),
    curveAdapter(options)
  ]
}
