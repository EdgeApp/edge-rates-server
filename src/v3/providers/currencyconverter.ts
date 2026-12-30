import { asNumber, asObject } from 'cleaners'
import fetch from 'node-fetch'

import { config } from '../../config'
import { hideFetchUrl, makeResponseError } from '../../utils/fetchErrors'
import { FIVE_SECONDS, THREE_SECONDS, TWENTY_FOUR_HOURS } from '../constants'
import type { NumberMap, RateBuckets, RateProvider } from '../types'
import {
  expandReturnedFiatRates,
  isCurrentFiat,
  reduceRequestedFiatRates
} from '../utils'

const {
  providers: {
    currencyConverter: { uri, apiKey }
  }
} = config

const asCurrencyConvertorQuotes = asObject(asNumber)

const dateOnly = (date: string): string => date.split('T')[0]

// The longest `date` to `endDate` range one request may ask for:
const MAX_RANGE_DAYS = 365

// The most requests one historical lookup may have open at once:
const maxOpenRequests = 20

const fetchQuotes = async (
  targetFiat: string,
  codes: string[],
  dateParams: string
): Promise<unknown> => {
  const pairs = codes.map(code => `${code}_${targetFiat}`).join(',')

  // `getRates` awaits each provider in turn, so a request that hangs here holds
  // up every fiat lookup behind it. Cloudflare in front of currencyconverter
  // can take many seconds to answer 521 or 522 while the API is down:
  try {
    const response = await fetch(
      `${uri}/api/v8/convert?q=${pairs}${dateParams}&apiKey=${apiKey}&compact=ultra`,
      { timeout: THREE_SECONDS }
    )
    if (!response.ok) {
      throw await makeResponseError('currencyConverter', response, apiKey)
    }
    return await response.json()
  } catch (error: unknown) {
    throw hideFetchUrl(error)
  }
}

const fetchCurrentRates = async (
  targetFiat: string,
  codes: string[]
): Promise<NumberMap> => {
  const quotes = asCurrencyConvertorQuotes(
    await fetchQuotes(targetFiat, codes, '')
  )
  const out: NumberMap = {}
  for (const [key, value] of Object.entries(quotes)) {
    out[key.replace(`_${targetFiat}`, '')] = value
  }
  return out
}

/**
 * Fetch past rates for a run of days in one request. currencyconverter answers
 * a `date` to `endDate` range with every day in it, keyed by `YYYY-MM-DD`.
 * Returns the rates for the requested days only, keyed like `dates`; a day or
 * code the response left out is simply absent.
 */
const fetchHistoricalRates = async (
  targetFiat: string,
  codes: string[],
  dates: string[]
): Promise<RateBuckets> => {
  const days = dates.map(dateOnly)
  const first = days[0]
  const last = days[days.length - 1]
  const dateParams =
    first === last ? `&date=${first}` : `&date=${first}&endDate=${last}`

  const quotes = asObject(asCurrencyConvertorQuotes)(
    await fetchQuotes(targetFiat, codes, dateParams)
  )
  const out: RateBuckets = new Map()
  dates.forEach((date, i) => {
    const rates: NumberMap = {}
    for (const [key, byDay] of Object.entries(quotes)) {
      const rate = byDay[days[i]]
      if (rate != null) rates[key.replace(`_${targetFiat}`, '')] = rate
    }
    out.set(date, rates)
  })
  return out
}

type FetchHistoricalRates = typeof fetchHistoricalRates

/**
 * Wraps `fetchRates` so only `maxOpenRequests` calls run at once and the rest
 * wait their turn. Calls still waiting after five seconds fail without being
 * sent. Otherwise, a long queue of requests that each time out would hold up
 * every provider after this one.
 */
const queueRequests = (
  fetchRates: FetchHistoricalRates,
  now: () => number
): FetchHistoricalRates => {
  const deadline = now() + FIVE_SECONDS
  const waiting: Array<() => void> = []
  let open = 0

  return async (...args) => {
    if (open >= maxOpenRequests) {
      // The call that finishes hands its place straight to this one:
      await new Promise<void>(resolve => waiting.push(resolve))
    } else {
      open++
    }
    try {
      if (now() >= deadline) {
        throw new Error('currencyconverter lookup ran out of time')
      }
      return await fetchRates(...args)
    } finally {
      const next = waiting.shift()
      if (next != null) next()
      else open--
    }
  }
}

/**
 * Fetch past rates for every date in `codesByDate`. Each currency code gets its
 * own ranged requests over the dates it was asked for, so every request holds
 * one currency pair, the fewest any plan's per-request pair cap allows.
 *
 * The range endpoint is experimental, so any date a range request did not
 * answer, because it failed or because its response left that date or the
 * whole code out, is asked for again on its own. A request that still fails is
 * logged and its dates are left out, so later providers can try them; it never
 * discards rates other requests already returned.
 */
export const fetchPastRates = async (
  targetFiat: string,
  codesByDate: Map<string, string[]>,
  fetchRequest: FetchHistoricalRates = fetchHistoricalRates,
  now: () => number = Date.now
): Promise<RateBuckets> => {
  const fetchRates = queueRequests(fetchRequest, now)
  const datesByCode = new Map<string, string[]>()
  codesByDate.forEach((codes, date) => {
    for (const code of codes) {
      const dates = datesByCode.get(code) ?? []
      dates.push(date)
      datesByCode.set(code, dates)
    }
  })

  const out: RateBuckets = new Map()
  const addResults = (results: RateBuckets): void => {
    results.forEach((rates, date) => {
      out.set(date, { ...out.get(date), ...rates })
    })
  }
  const hasRate = (code: string, date: string): boolean =>
    out.get(date)?.[code] != null

  const fetchRun = async (code: string, dates: string[]): Promise<void> => {
    try {
      addResults(await fetchRates(targetFiat, [code], dates))
    } catch (error: unknown) {
      console.error(
        `currencyconverter request for ${code} on ${dates.length} dates failed`,
        error
      )
    }
    // A single date has nothing left to retry on its own:
    if (dates.length === 1) return

    const missing = dates.filter(date => !hasRate(code, date))
    if (missing.length === 0) return
    console.error(
      `currencyconverter range for ${code} left out ${missing.length} of ${dates.length} dates, asking for each alone`
    )
    const settled = await Promise.allSettled(
      missing.map(async date => await fetchRates(targetFiat, [code], [date]))
    )
    settled.forEach((result, i) => {
      if (result.status === 'fulfilled') addResults(result.value)
      else {
        console.error(
          `currencyconverter request for ${code} on ${missing[i]} failed`,
          result.reason
        )
      }
    })
  }

  const runs: Array<Promise<void>> = []
  datesByCode.forEach((dates, code) => {
    for (const run of groupDateRanges(dates)) runs.push(fetchRun(code, run))
  })
  await Promise.all(runs)
  return out
}

/**
 * Split ISO dates into sorted runs that each fit one range request.
 */
export const groupDateRanges = (
  dates: string[],
  maxDays: number = MAX_RANGE_DAYS
): string[][] => {
  const sorted = [...dates].sort()
  const groups: string[][] = []
  for (const date of sorted) {
    const group = groups[groups.length - 1]
    if (
      group != null &&
      Date.parse(date) - Date.parse(group[0]) < maxDays * TWENTY_FOUR_HOURS
    ) {
      group.push(date)
    } else {
      groups.push([date])
    }
  }
  return groups
}

export const currencyconverter: RateProvider = {
  providerId: 'currencyconverter',
  type: 'api',
  getFiatRates: async ({ targetFiat, requestedRates }, rightNow) => {
    if (apiKey == null) {
      return {
        foundRates: new Map(),
        requestedRates
      }
    }

    const rateBuckets = reduceRequestedFiatRates(requestedRates, rightNow)

    const allResults: RateBuckets = new Map()
    const promises: Array<Promise<void>> = []
    const pastCodesByDate = new Map<string, string[]>()
    rateBuckets.forEach((ids, date) => {
      if (isCurrentFiat(new Date(date), rightNow)) {
        // Log a failure here rather than rejecting, so it does not discard the
        // past rates fetched alongside it:
        promises.push(
          fetchCurrentRates(targetFiat, Array.from(ids))
            .then(results => {
              allResults.set(date, results)
            })
            .catch((error: unknown) => {
              console.error(
                'Error getting current rates from currencyconverter',
                error
              )
            })
        )
      } else {
        pastCodesByDate.set(date, Array.from(ids))
      }
    })

    if (pastCodesByDate.size > 0) {
      promises.push(
        fetchPastRates(targetFiat, pastCodesByDate).then(results => {
          results.forEach((rates, date) => allResults.set(date, rates))
        })
      )
    }
    await Promise.all(promises)

    const out = expandReturnedFiatRates(requestedRates, allResults)

    return {
      foundRates: out.foundRates,
      requestedRates: out.requestedRates
    }
  }
}
