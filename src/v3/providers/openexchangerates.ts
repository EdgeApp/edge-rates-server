import { asNumber, asObject } from 'cleaners'
import fetch from 'node-fetch'

import { config } from '../../config'
import { ONE_HOUR, ONE_MINUTE, THREE_SECONDS } from '../constants'
import type { NumberMap, RateBuckets, RateProvider } from '../types'
import {
  expandReturnedFiatRates,
  isCurrentFiat,
  reduceRequestedFiatRates
} from '../utils'

/**
 * A fallback for current fiat rates, for the rare times currencyconverter is
 * down. It sits after currencyconverter, so it only sees the fiat codes that
 * provider failed to return. Historical rates are left to other providers.
 *
 * The free plan allows about 1,000 requests a month and publishes new rates
 * hourly, so one request fetches every currency at once and the table is
 * reused until an hour after the `timestamp` it was published at.
 */

const {
  providers: {
    openExchangeRates: { uri, apiKey }
  }
} = config

const asLatestResponse = asObject({
  // Units of each currency per one USD, the only base the free plan allows:
  rates: asObject(asNumber),
  // Unix seconds at which these rates were published:
  timestamp: asNumber
})

interface CachedTable {
  expiresAt: number
  rates: NumberMap
}

let cachedTable: CachedTable | undefined
let pendingTable: Promise<NumberMap> | undefined
// After a failed fetch, wait this long before trying again, so an outage here
// on top of one at currencyconverter does not spend the monthly quota:
let retryAfter = 0
const RETRY_DELAY = ONE_MINUTE
// Keep a table at least this long, so rates published late, or a timestamp
// already more than an hour old, cannot send a request every time:
const MIN_CACHE_TIME = 5 * ONE_MINUTE

const tableExpiry = (timestamp: number): number =>
  Math.max(timestamp * 1000 + ONE_HOUR, Date.now() + MIN_CACHE_TIME)

const fetchLatestTable = async (): Promise<CachedTable> => {
  const response = await fetch(`${uri}/api/latest.json?app_id=${apiKey}`, {
    timeout: THREE_SECONDS
  })
  if (!response.ok) {
    throw new Error(
      `openexchangerates returned with status: ${response.status}`
    )
  }
  const { rates, timestamp } = asLatestResponse(await response.json())
  return { expiresAt: tableExpiry(timestamp), rates }
}

/**
 * The latest USD table, cached until it expires. Concurrent callers share one
 * request.
 */
const getLatestTable = async (): Promise<NumberMap | undefined> => {
  if (cachedTable != null && Date.now() < cachedTable.expiresAt) {
    return cachedTable.rates
  }
  if (Date.now() < retryAfter) return undefined

  if (pendingTable == null) {
    pendingTable = fetchLatestTable()
      .then(table => {
        cachedTable = table
        return table.rates
      })
      .catch((error: unknown) => {
        retryAfter = Date.now() + RETRY_DELAY
        throw error
      })
      .finally(() => {
        pendingTable = undefined
      })
  }
  return await pendingTable
}

/**
 * Converts the USD table into the value of one unit of each code in
 * `targetFiat`, the same shape currencyconverter returns.
 */
export const toTargetRates = (
  table: NumberMap,
  targetFiat: string,
  codes: string[]
): NumberMap => {
  const targetPerUsd = targetFiat === 'USD' ? 1 : table[targetFiat]
  const out: NumberMap = {}
  if (targetPerUsd == null || targetPerUsd <= 0) return out
  for (const code of codes) {
    const codePerUsd = code === 'USD' ? 1 : table[code]
    if (codePerUsd == null || codePerUsd <= 0) continue
    out[code] = targetPerUsd / codePerUsd
  }
  return out
}

export const openexchangerates: RateProvider = {
  providerId: 'openexchangerates',
  type: 'api',
  getFiatRates: async ({ targetFiat, requestedRates }, rightNow) => {
    const noRates = { foundRates: new Map(), requestedRates }
    if (apiKey == null || apiKey === '') return noRates

    const currentBuckets: Array<[string, string[]]> = []
    reduceRequestedFiatRates(requestedRates, rightNow).forEach((ids, date) => {
      if (isCurrentFiat(new Date(date), rightNow)) {
        currentBuckets.push([date, Array.from(ids)])
      }
    })
    if (currentBuckets.length === 0) return noRates

    const table = await getLatestTable()
    if (table == null) return noRates

    const allResults: RateBuckets = new Map()
    for (const [date, codes] of currentBuckets) {
      allResults.set(date, toTargetRates(table, targetFiat, codes))
    }
    return expandReturnedFiatRates(requestedRates, allResults)
  }
}
