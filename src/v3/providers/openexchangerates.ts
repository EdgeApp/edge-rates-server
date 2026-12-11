import { asJSON, asNumber, asObject, asOptional } from 'cleaners'
import fetch from 'node-fetch'

import { config } from '../../config'
import { hideFetchUrl, makeResponseError } from '../../utils/fetchErrors'
import { ONE_HOUR, ONE_MINUTE, THREE_SECONDS } from '../constants'
import type { NumberMap, RateBuckets, RateProvider } from '../types'
import {
  expandReturnedFiatRates,
  isCurrentFiat,
  reduceRequestedFiatRates
} from '../utils'
import { client } from './redis'

/**
 * A fallback for current fiat rates, for the rare times currencyconverter is
 * down. It sits after currencyconverter, so it only sees the fiat codes that
 * provider failed to return. Historical rates are left to other providers.
 *
 * The free plan allows about 1,000 requests a month, so one request fetches
 * every currency at once and all workers on a server share the table through
 * its redis. Two servers that each replace it every two hours spend at most
 * about 750 requests a month, even when some code always ends up here.
 */

const {
  providers: {
    openExchangeRates: { uri, apiKey }
  }
} = config

const asLatestResponse = asObject({
  // Units of each currency per one USD, the only base the free plan allows:
  rates: asObject(asNumber)
})

// What redis holds. An entry without rates marks a request that is in flight
// or failed recently:
const asStoredTable = asJSON(
  asObject({ rates: asOptional(asObject(asNumber)) })
)

const cacheTime = 2 * ONE_HOUR
// After starting a fetch that fails, wait this long before trying again, so an outage here
// on top of one at currencyconverter does not spend the monthly quota:
const retryDelay = ONE_MINUTE

const fetchLatest = async (): Promise<NumberMap> => {
  try {
    const response = await fetch(`${uri}/api/latest.json`, {
      headers: { Authorization: `Token ${apiKey}` },
      timeout: THREE_SECONDS
    })
    if (!response.ok) {
      throw await makeResponseError('openexchangerates', response, apiKey)
    }
    return asLatestResponse(await response.json()).rates
  } catch (error: unknown) {
    throw hideFetchUrl(error)
  }
}

/** One stored value that expires, shared by every worker on a server. */
export interface TableStore {
  get: () => Promise<string | null>
  /** Stores `value` only if there is none, and returns whether it did. */
  claim: (value: string, lifetimeMs: number) => Promise<boolean>
  set: (value: string, lifetimeMs: number) => Promise<unknown>
}

/**
 * Returns a getter for the USD table, which keeps the table and any recent
 * failure in `store`. Concurrent callers in one worker share one request.
 * Across workers, only the one that claims the empty store sends a request.
 * The others go without a table until it arrives.
 */
export const makeTableGetter = (
  fetchTable: () => Promise<NumberMap>,
  store: TableStore
): (() => Promise<NumberMap | undefined>) => {
  let pendingTable: Promise<NumberMap | undefined> | undefined

  const loadTable = async (): Promise<NumberMap | undefined> => {
    const stored = await store.get()
    if (stored != null) return asStoredTable(stored).rates

    // The claim doubles as the failure mark, so a failed request has nothing
    // to write and cannot replace a good table:
    if (!(await store.claim('{}', retryDelay))) return
    const rates = await fetchTable()
    await store.set(JSON.stringify({ rates }), cacheTime)
    return rates
  }

  return async () => {
    pendingTable ??= loadTable().finally(() => {
      pendingTable = undefined
    })
    return await pendingTable
  }
}

const redisKey = 'openexchangerates:latest'
const getLatestTable = makeTableGetter(fetchLatest, {
  get: async () => await client.get(redisKey),
  claim: async (value, lifetimeMs) =>
    (await client.set(redisKey, value, { NX: true, PX: lifetimeMs })) != null,
  set: async (value, lifetimeMs) =>
    await client.set(redisKey, value, { PX: lifetimeMs })
})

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
