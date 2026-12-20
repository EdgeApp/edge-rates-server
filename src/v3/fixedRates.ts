import type { FixedRates } from '../config'
import { readRateDocs as readCouchRateDocs } from './providers/couch'
import { defaultFiat } from './providers/edgerates/defaults'
import type {
  CryptoRateMap,
  EdgeAsset,
  FiatRateMap,
  GetRatesParams,
  IncomingGetRatesParams,
  RateBuckets,
  RateDocument,
  V2CurrencyCodeMap
} from './types'
import {
  expandReturnedCryptoRates,
  expandReturnedFiatRates,
  isCurrent,
  isCurrentFiat,
  isPositiveNumber,
  reduceRequestedCryptoRates,
  reduceRequestedFiatRates,
  toCryptoKey
} from './utils'

/**
 * Reads `rates_data` documents by id. A missing, deleted or malformed
 * document is left out of the answer, and every value it returns is a
 * positive number (`isPositiveNumber`).
 */
export type ReadRateDocs = (ids: string[]) => Promise<Map<string, RateDocument>>

/**
 * Refuses a fixed-rates config that could not answer consistently,
 * naming the offending field. Runs once when the server starts.
 */
export const checkFixedRates = (fixedRates: FixedRates): void => {
  if (!isPositiveNumber(fixedRates.default)) {
    throw new Error(
      `fixedRates.default must be a finite positive number, not ${String(
        fixedRates.default
      )}`
    )
  }

  const cryptoKeys = new Set<string>()
  const fiatCurrencies = new Set<string>()
  fixedRates.overrides.forEach((override, i) => {
    const field = `fixedRates.overrides[${i}]`
    if (!isPositiveNumber(override.rate)) {
      throw new Error(
        `${field}.rate must be a finite positive number, not ${String(
          override.rate
        )}`
      )
    }

    const { pluginId, tokenId, fiatCurrency } = override
    if (pluginId != null) {
      if (fiatCurrency != null) {
        throw new Error(`${field} names both pluginId and fiatCurrency`)
      }
      if (pluginId === '') {
        throw new Error(`${field}.pluginId cannot be empty`)
      }
      const key = toCryptoKey({ pluginId, tokenId })
      if (cryptoKeys.has(key)) {
        throw new Error(`${field}.pluginId ${key} is a duplicate`)
      }
      cryptoKeys.add(key)
      return
    }

    if (fiatCurrency == null) {
      throw new Error(`${field} names neither pluginId nor fiatCurrency`)
    }
    if (tokenId !== undefined) {
      throw new Error(`${field}.tokenId belongs on a crypto override only`)
    }
    if (!/^iso:[A-Z]{3}$/.test(fiatCurrency)) {
      throw new Error(
        `${field}.fiatCurrency must be iso: plus three capital letters, not ${fiatCurrency}`
      )
    }
    if (fiatCurrency === 'iso:USD') {
      throw new Error(
        `${field}.fiatCurrency cannot be iso:USD, which is always 1`
      )
    }
    if (fiatCurrencies.has(fiatCurrency)) {
      throw new Error(`${field}.fiatCurrency ${fiatCurrency} is a duplicate`)
    }
    fiatCurrencies.add(fiatCurrency)
  })
}

interface OverrideMaps {
  /** USD per unit, by `assetKey` */
  crypto: Map<string, number>
  /** Units per USD, by `iso:` fiat currency */
  fiat: Map<string, number>
}

/** Keys an asset by its exact pluginId and tokenId (absent is null). */
const assetKey = (
  pluginId: string,
  tokenId: string | null | undefined
): string => JSON.stringify([pluginId, tokenId ?? null])

/** The overrides of each config, indexed once on first use. */
const overrideMapsCache = new WeakMap<FixedRates, OverrideMaps>()
const overrideMapsOf = (fixedRates: FixedRates): OverrideMaps => {
  let maps = overrideMapsCache.get(fixedRates)
  if (maps == null) {
    maps = { crypto: new Map(), fiat: new Map() }
    for (const {
      rate,
      pluginId,
      tokenId,
      fiatCurrency
    } of fixedRates.overrides) {
      // `checkFixedRates` has refused duplicates:
      if (pluginId != null) maps.crypto.set(assetKey(pluginId, tokenId), rate)
      else if (fiatCurrency != null) maps.fiat.set(fiatCurrency, rate)
    }
    overrideMapsCache.set(fixedRates, maps)
  }
  return maps
}

/**
 * USD per one unit of the asset: its crypto override, else the default.
 */
export const usdOf = (fixedRates: FixedRates, asset: EdgeAsset): number =>
  overrideMapsOf(fixedRates).crypto.get(
    assetKey(asset.pluginId, asset.tokenId)
  ) ?? fixedRates.default

/**
 * Units of the fiat (a bare code, such as `EUR`) per one USD:
 * its fiat override, else 1. USD is always 1.
 */
export const perUsdOf = (fixedRates: FixedRates, fiatCode: string): number => {
  if (fiatCode === 'USD') return 1
  return overrideMapsOf(fixedRates).fiat.get(`iso:${fiatCode}`) ?? 1
}

const datedKey = (isoDate: Date, key: string): string =>
  `${isoDate.toISOString()}_${key}`

/**
 * Answers a mapped `/v3/rates` request from the fixed-rates config, and for
 * historical entries from the stored `rates_data` rows, each stored value
 * falling back to the config on its own. Touches no Redis, leaderboard or
 * provider.
 *
 * - crypto -> fiat X = usdOf(asset) * perUsdOf(X)
 * - fiat A -> fiat B = perUsdOf(B) / perUsdOf(A)
 */
export const fixedRatesV3 = async (
  params: GetRatesParams,
  rightNow: Date,
  fixedRates: FixedRates,
  // Tests pass their own reader:
  readRateDocs: ReadRateDocs = readCouchRateDocs
): Promise<GetRatesParams> => {
  const { targetFiat } = params

  // Collect the historical values to look up, keyed as the providers key them:
  const historicalCrypto: CryptoRateMap = new Map()
  const historicalFiat: FiatRateMap = new Map()
  const addFiat = (fiatCode: string, isoDate: Date): void => {
    if (fiatCode === 'USD') return
    historicalFiat.set(datedKey(isoDate, fiatCode), {
      isoDate,
      fiatCode,
      rate: undefined
    })
  }
  for (const crypto of params.crypto) {
    if (!isCurrent(crypto.isoDate, rightNow)) {
      historicalCrypto.set(
        datedKey(crypto.isoDate, toCryptoKey(crypto.asset)),
        crypto
      )
    }
    // The fiat leg is historical by the fiat rule, as a fiat entry is:
    if (!isCurrentFiat(crypto.isoDate, rightNow)) {
      addFiat(targetFiat, crypto.isoDate)
    }
  }
  for (const fiat of params.fiat) {
    if (isCurrentFiat(fiat.isoDate, rightNow)) continue
    addFiat(fiat.fiatCode, fiat.isoDate)
    addFiat(targetFiat, fiat.isoDate)
  }

  // Read the rows, bucketed as the couch provider buckets them:
  const storedCrypto = new Map<string, number>()
  const storedFiat = new Map<string, number>()
  const ids = new Set<string>([
    ...reduceRequestedCryptoRates(historicalCrypto, rightNow).keys(),
    ...reduceRequestedFiatRates(historicalFiat, rightNow).keys()
  ])
  if (ids.size > 0) {
    // A failed read leaves every value on the config, as a missing row does:
    const docs = await readRateDocs(Array.from(ids)).catch((error: unknown) => {
      console.error('fixed rates: reading rates_data failed:', error)
      return new Map<string, RateDocument>()
    })
    const cryptoBuckets: RateBuckets = new Map()
    const fiatBuckets: RateBuckets = new Map()
    docs.forEach((doc, id) => {
      const cryptoBucket: Record<string, number> = {}
      for (const [key, value] of Object.entries(doc.crypto)) {
        cryptoBucket[key] = value.USD
      }
      cryptoBuckets.set(id, cryptoBucket)
      const fiatBucket: Record<string, number> = {}
      for (const [key, value] of Object.entries(doc.fiat)) {
        fiatBucket[key] = value.USD
      }
      fiatBuckets.set(id, fiatBucket)
    })
    expandReturnedCryptoRates(
      historicalCrypto,
      rightNow,
      cryptoBuckets
    ).foundRates.forEach((rate, key) => {
      if (rate.rate != null) storedCrypto.set(key, rate.rate)
    })
    expandReturnedFiatRates(historicalFiat, fiatBuckets).foundRates.forEach(
      (rate, key) => {
        if (rate.rate != null) storedFiat.set(key, rate.rate)
      }
    )
  }

  // Units of a fiat per one USD on a date. A stored row holds USD per one unit:
  const perUsdAt = (
    fiatCode: string,
    isoDate: Date,
    historical: boolean
  ): number => {
    if (fiatCode === 'USD') return 1
    const usdPerUnit = historical
      ? storedFiat.get(datedKey(isoDate, fiatCode))
      : undefined
    return usdPerUnit != null ? 1 / usdPerUnit : perUsdOf(fixedRates, fiatCode)
  }

  const crypto = params.crypto.map(entry => {
    const historical = !isCurrent(entry.isoDate, rightNow)
    const usd =
      (historical
        ? storedCrypto.get(datedKey(entry.isoDate, toCryptoKey(entry.asset)))
        : undefined) ?? usdOf(fixedRates, entry.asset)
    const fiatHistorical = !isCurrentFiat(entry.isoDate, rightNow)
    const rate = usd * perUsdAt(targetFiat, entry.isoDate, fiatHistorical)
    return { ...entry, rate }
  })

  const fiat = params.fiat.map(entry => {
    const historical = !isCurrentFiat(entry.isoDate, rightNow)
    const rate =
      perUsdAt(targetFiat, entry.isoDate, historical) /
      perUsdAt(entry.fiatCode, entry.isoDate, historical)
    return { ...entry, rate }
  })

  return { targetFiat, crypto, fiat }
}

/**
 * The fiat codes today's server can price: the currency codes this runtime
 * knows (its ICU list, close to ISO 4217) and every fiat the edgerates engine
 * asks for, which adds retired and local codes such as VEF, MRO and GGP.
 */
const knownFiatCodes = new Set<string>([
  ...((
    Intl as { supportedValuesOf?: (key: 'currency') => string[] }
  ).supportedValuesOf?.('currency') ?? []),
  ...defaultFiat
])

/**
 * Drops from the v3 form of a v2 request the codes today's server cannot
 * price: a crypto code missing from the v2 currency code map, and a fiat
 * code outside `knownFiatCodes`. Fixed rates would otherwise price them, so the
 * v2 answer says `No rate found` for them, as it does without fixed rates.
 */
export const withoutUnknownV2Codes = (
  params: IncomingGetRatesParams,
  currencyPairs: string[],
  currencyCodeMap: V2CurrencyCodeMap
): IncomingGetRatesParams => {
  // `convertV2` gives an unmapped code the asset `{ pluginId: CODE }`:
  const unknownPluginIds = new Set<string>()
  for (const pair of currencyPairs) {
    for (const code of pair.split('_')) {
      if (code.startsWith('iso:') || currencyCodeMap[code] != null) continue
      unknownPluginIds.add(code.toUpperCase())
    }
  }

  return {
    ...params,
    crypto: params.crypto.filter(
      entry =>
        (entry.asset.tokenId ?? null) !== null ||
        !unknownPluginIds.has(entry.asset.pluginId)
    ),
    fiat: params.fiat.filter(entry => knownFiatCodes.has(entry.fiatCode))
  }
}
