import { asArray, asNumber, asObject, asOptional, asString } from 'cleaners'
import fetch from 'node-fetch'

import { config } from '../../config'
import { makeResponseError } from '../../utils/fetchErrors'
import { THREE_SECONDS } from '../constants'
import type { NumberMap, RateBuckets, RateProvider, TokenMap } from '../types'
import {
  expandReturnedCryptoRates,
  isCurrent,
  reduceRequestedCryptoRates
} from '../utils'

const { uri } = config.providers.coinstore

const asCoinstoreTrade = asObject({
  price: asString
})

// Coinstore answers errors with a 200 status and puts the real one in `code`:
const asCoinstoreResponse = asObject({
  code: asNumber,
  data: asOptional(asArray(asCoinstoreTrade)),
  message: asOptional(asString)
})

/** Reads the LLD price from a response holding only its latest trade. */
export const parseCoinstoreResponse = (json: unknown): NumberMap => {
  const { code, data, message } = asCoinstoreResponse(json)
  if (code !== 0 || data == null) {
    throw new Error(`Coinstore returned code ${code}: ${message ?? ''}`)
  }
  const price = Number(data[0]?.price)
  return Number.isFinite(price) && price > 0 ? { LLD: price } : {}
}

const fetchCoinstore = async (): Promise<NumberMap> => {
  const response = await fetch(`${uri}/api/v1/market/trade/LLDUSDT?size=1`, {
    timeout: THREE_SECONDS
  })
  if (response.status !== 200) {
    throw await makeResponseError('Coinstore', response)
  }
  return parseCoinstoreResponse(await response.json())
}

const coinstoreTokenIdMap: TokenMap = {
  liberland: {
    id: 'LLD',
    displayName: 'Liberland Dollar'
  }
}

export const coinstore: RateProvider = {
  providerId: 'coinstore',
  type: 'api',
  getCryptoRates: async ({ targetFiat, requestedRates }, rightNow) => {
    // This is a LLD-only provider so we can check to exit early
    if (targetFiat !== 'USD') {
      return {
        foundRates: new Map(),
        requestedRates
      }
    }

    const rateBuckets = reduceRequestedCryptoRates(
      requestedRates,
      rightNow,
      coinstoreTokenIdMap
    )

    const allResults: RateBuckets = new Map()
    const promises: Array<Promise<void>> = []
    rateBuckets.forEach((ids, date) => {
      if (isCurrent(new Date(date), rightNow) && ids.has('LLD')) {
        promises.push(
          fetchCoinstore().then(results => {
            allResults.set(date, results)
          })
        )
      }
    })
    await Promise.all(promises)

    const out = expandReturnedCryptoRates(
      requestedRates,
      rightNow,
      allResults,
      coinstoreTokenIdMap
    )
    return {
      foundRates: out.foundRates,
      requestedRates: out.requestedRates
    }
  }
}
