import type { FixedRates } from '../config'
import type {
  CryptoRateMap,
  EdgeAsset,
  FiatRateMap,
  GetRatesParams,
  RateBuckets,
  RateDocument
} from './types'
import {
  expandReturnedCryptoRates,
  expandReturnedFiatRates,
  isCurrent,
  isCurrentFiat,
  reduceRequestedCryptoRates,
  reduceRequestedFiatRates,
  toCryptoKey
} from './utils'

/**
 * Reads `rates_data` documents by id. A missing, deleted or malformed
 * document is left out of the answer.
 */
export type ReadRateDocs = (ids: string[]) => Promise<Map<string, RateDocument>>

const isPositiveNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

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
    if (pluginId != null && fiatCurrency != null) {
      throw new Error(`${field} names both pluginId and fiatCurrency`)
    }
    if (pluginId == null && fiatCurrency == null) {
      throw new Error(`${field} names neither pluginId nor fiatCurrency`)
    }

    if (fiatCurrency != null) {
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
      return
    }

    if (pluginId === '') {
      throw new Error(`${field}.pluginId cannot be empty`)
    }
    const key = toCryptoKey({ pluginId: pluginId!, tokenId })
    if (cryptoKeys.has(key)) {
      throw new Error(`${field}.pluginId ${key} is a duplicate`)
    }
    cryptoKeys.add(key)
  })
}

/**
 * USD per one unit of the asset: its crypto override, else the default.
 */
export const usdOf = (fixedRates: FixedRates, asset: EdgeAsset): number => {
  const tokenId = asset.tokenId ?? null
  const override = fixedRates.overrides.find(
    o =>
      o.pluginId != null &&
      o.pluginId === asset.pluginId &&
      (o.tokenId ?? null) === tokenId
  )
  return override?.rate ?? fixedRates.default
}

/**
 * Units of the fiat (a bare code, such as `EUR`) per one USD:
 * its fiat override, else 1. USD is always 1.
 */
export const perUsdOf = (fixedRates: FixedRates, fiatCode: string): number => {
  if (fiatCode === 'USD') return 1
  const override = fixedRates.overrides.find(
    o => o.fiatCurrency === `iso:${fiatCode}`
  )
  return override?.rate ?? 1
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
  readRateDocs: ReadRateDocs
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
    if (isCurrent(crypto.isoDate, rightNow)) continue
    historicalCrypto.set(
      datedKey(crypto.isoDate, toCryptoKey(crypto.asset)),
      crypto
    )
    addFiat(targetFiat, crypto.isoDate)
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
    const docs = await readRateDocs(Array.from(ids))
    const cryptoBuckets: RateBuckets = new Map()
    const fiatBuckets: RateBuckets = new Map()
    docs.forEach((doc, id) => {
      const cryptoBucket: Record<string, number> = {}
      for (const [key, value] of Object.entries(doc.crypto)) {
        if (isPositiveNumber(value.USD)) cryptoBucket[key] = value.USD
      }
      cryptoBuckets.set(id, cryptoBucket)
      const fiatBucket: Record<string, number> = {}
      for (const [key, value] of Object.entries(doc.fiat)) {
        if (isPositiveNumber(value.USD)) fiatBucket[key] = value.USD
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
    const rate = usd * perUsdAt(targetFiat, entry.isoDate, historical)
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
