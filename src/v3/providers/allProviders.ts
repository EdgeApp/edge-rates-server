import type { RateProvider } from '../types'
import { coingecko } from './coingecko/coingecko'
import { coinmarketcap } from './coinmarketcap/coinmarketcap'
// import { coinmonitor } from './coinmonitor'
import { coinstore } from './coinstore'
import { constantRates } from './constantRates'
import { couch } from './couch'
import { currencyconverter } from './currencyconverter'
import { edgerates } from './edgerates/edgerates'
import { midgard } from './midgard'
import { openexchangerates } from './openexchangerates'
import { redis } from './redis'
import { wazirx } from './wazirx'

// Order matters here. The array will determine the order of priority within each provider type.
const looselyOrderedProviders: RateProvider[] = [
  edgerates,
  // coinmonitor, // down?
  midgard,
  wazirx,
  coinmarketcap,
  coingecko,
  coinstore, // LLD only, and its last trade can be days old
  constantRates,
  currencyconverter,
  openexchangerates,
  couch,
  redis
]

export const memoryProviders = looselyOrderedProviders.filter(
  p => p.type === 'memory'
)
export const dbProviders = looselyOrderedProviders.filter(p => p.type === 'db')
export const apiProviders = looselyOrderedProviders.filter(
  p => p.type === 'api'
)
