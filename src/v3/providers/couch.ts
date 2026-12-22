import {
  asMaybe,
  asObject,
  asString,
  asValue,
  type Cleaner,
  uncleaner
} from 'cleaners'
import {
  asCouchDoc,
  bulkGet,
  connectCouch,
  type CouchDoc
} from 'edge-server-tools'
import type nano from 'nano'

import { config } from '../../config'
import {
  asRateDocument,
  type RateBuckets,
  type RateDocument,
  type RateProvider,
  type UpdateRatesParams
} from '../types'
import {
  expandReturnedCryptoRates,
  expandReturnedFiatRates,
  groupCryptoRatesByTime,
  groupFiatRatesByTime,
  isPositiveNumber,
  reduceRequestedCryptoRates,
  reduceRequestedFiatRates
} from '../utils'

const couchDB = connectCouch(config.couchUri)
export const dbSettings: nano.DocumentScope<any> =
  couchDB.default.db.use<any>('rates_settings')
export const dbData: nano.DocumentScope<RateDocument> =
  couchDB.default.db.use<RateDocument>('rates_data')

const asRatesDoc = asCouchDoc(asRateDocument)
const wasRatesDoc = uncleaner(asRatesDoc)

const asPositiveNumber: Cleaner<number> = raw => {
  if (!isPositiveNumber(raw)) throw new TypeError('Expected a positive number')
  return raw
}
const asStoredRate = asObject({ USD: asPositiveNumber })

/**
 * Reads one section (`crypto` or `fiat`) of a stored `rates_data` row value
 * by value, so one bad value falls back to the config alone. Only a positive
 * number is usable. A missing section is empty. Whatever is left out is
 * logged with the row's id.
 */
const readRateSection = (
  id: string,
  name: string,
  raw: unknown
): Record<string, { USD: number }> => {
  const out: Record<string, { USD: number }> = {}
  if (raw == null) return out
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`fixed rates: rates_data ${id} ${name} is not an object`)
    return out
  }
  for (const [key, value] of Object.entries(raw)) {
    const rate = asMaybe(asStoredRate)(value)
    if (rate != null) out[key] = rate
    else {
      console.warn(
        `fixed rates: rates_data ${id} ${name}.${key}.USD is not a positive number`
      )
    }
  }
  return out
}

/**
 * Reads `rates_data` documents by id, leaving out missing and deleted ones.
 * Each section and each value is read on its own (`readRateSection`). The
 * fixed-rates mode reads its stored history with this.
 */
export const readRateDocs = async (
  ids: string[]
): Promise<Map<string, RateDocument>> => {
  const out = new Map<string, RateDocument>()
  const documents = await bulkGet<RateDocument>(
    config.couchUri,
    'rates_data',
    ids.map(id => ({ id }))
  )
  for (const result of documents.results) {
    for (const doc of result.docs) {
      if ('error' in doc) continue
      if (asMaybe(asDeletedCouchDoc)(doc.ok) != null) continue
      const raw: { crypto?: unknown; fiat?: unknown } = doc.ok
      out.set(result.id, {
        crypto: readRateSection(result.id, 'crypto', raw.crypto),
        fiat: readRateSection(result.id, 'fiat', raw.fiat)
      })
    }
  }
  return out
}

export const couch: RateProvider = {
  providerId: 'couch',
  type: 'db',
  getCryptoRates: async ({ targetFiat, requestedRates }, rightNow) => {
    if (targetFiat !== 'USD') {
      return {
        foundRates: new Map(),
        requestedRates
      }
    }

    const rateBuckets = reduceRequestedCryptoRates(requestedRates, rightNow)

    const allResults: RateBuckets = new Map()

    const documents = await bulkGet<RateDocument>(
      config.couchUri,
      'rates_data',
      Array.from(rateBuckets.keys()).map(id => ({ id }))
    )

    for (const result of documents.results) {
      for (const doc of result.docs) {
        if ('error' in doc) continue

        // Handle deleted documents
        const maybeDeletedDoc = asMaybe(asDeletedCouchDoc)(doc.ok)
        if (maybeDeletedDoc != null) {
          continue
        }

        const rateDoc = asMaybe(asRatesDoc)(doc.ok)?.doc
        if (rateDoc == null) continue

        const cryptoMapDate = allResults.get(result.id) ?? {}

        Object.entries(rateDoc.crypto).forEach(([pluginIdTokenId, rate]) => {
          cryptoMapDate[pluginIdTokenId] = rate.USD
        })
        allResults.set(result.id, cryptoMapDate)
      }
    }

    const out = expandReturnedCryptoRates(requestedRates, rightNow, allResults)

    return {
      foundRates: out.foundRates,
      requestedRates: out.requestedRates
    }
  },
  getFiatRates: async ({ targetFiat, requestedRates }, rightNow) => {
    if (targetFiat !== 'USD') {
      return {
        foundRates: new Map(),
        requestedRates
      }
    }

    const rateBuckets = reduceRequestedFiatRates(requestedRates, rightNow)

    const allResults: RateBuckets = new Map()

    const documents = await bulkGet<RateDocument>(
      config.couchUri,
      'rates_data',
      Array.from(rateBuckets.keys()).map(id => ({ id }))
    )

    for (const result of documents.results) {
      for (const doc of result.docs) {
        if ('error' in doc) continue

        // Handle deleted documents
        const maybeDeletedDoc = asMaybe(asDeletedCouchDoc)(doc.ok)
        if (maybeDeletedDoc != null) {
          continue
        }

        const rateDoc = asMaybe(asRatesDoc)(doc.ok)?.doc
        if (rateDoc == null) continue

        const fiatMapDate = allResults.get(result.id) ?? {}

        Object.entries(rateDoc.fiat).forEach(([fiatCode, rate]) => {
          fiatMapDate[fiatCode] = rate.USD
        })
        allResults.set(result.id, fiatMapDate)
      }
    }

    const out = expandReturnedFiatRates(requestedRates, allResults)

    return {
      foundRates: out.foundRates,
      requestedRates: out.requestedRates
    }
  },
  updateRates: async (
    params: UpdateRatesParams,
    rightNow: Date
  ): Promise<void> => {
    if (params.targetFiat !== 'USD') {
      return
    }
    if (params.crypto.size === 0 && params.fiat.size === 0) {
      return
    }

    const cryptoRateBuckets = groupCryptoRatesByTime(params.crypto, rightNow)
    const fiatRateBuckets = groupFiatRatesByTime(params.fiat, rightNow)

    const ids = new Set<string>([
      ...cryptoRateBuckets.keys(),
      ...fiatRateBuckets.keys()
    ])

    const bulkGetResult = await bulkGet<RateDocument>(
      config.couchUri,
      'rates_data',
      Array.from(ids.keys()).map(id => ({ id }))
    )

    const docsMap = new Map<string, CouchDoc<RateDocument>>()

    for (const result of bulkGetResult.results) {
      const document = result.docs[0]

      // Handle missing documents
      if ('error' in document) {
        docsMap.set(result.id, {
          id: result.id,
          doc: {
            crypto: {},
            fiat: {}
          }
        })
        continue
      }

      // Handle deleted documents
      const maybeDeletedDoc = asMaybe(asDeletedCouchDoc)(document.ok)
      if (maybeDeletedDoc != null) {
        docsMap.set(result.id, {
          id: result.id,
          doc: {
            crypto: {},
            fiat: {}
          }
        })
        continue
      }

      // Handle existing documents
      const couchDoc = asMaybe(asRatesDoc)(document.ok)
      if (couchDoc == null) {
        docsMap.set(result.id, {
          id: result.id,
          doc: {
            crypto: {},
            fiat: {}
          }
        })
        continue
      }
      docsMap.set(result.id, couchDoc)
    }

    cryptoRateBuckets.forEach((rates, date) => {
      const couchDoc = docsMap.get(date)
      if (couchDoc == null) {
        return
      }
      couchDoc.doc.crypto = {
        ...couchDoc.doc.crypto,
        ...Object.entries(rates).reduce((acc, [asset, rate]) => {
          acc[asset] = {
            USD: rate
          }
          return acc
        }, {})
      }
    })
    fiatRateBuckets.forEach((rates, date) => {
      const couchDoc = docsMap.get(date)
      if (couchDoc == null) {
        return
      }
      couchDoc.doc.fiat = {
        ...couchDoc.doc.fiat,
        ...Object.entries(rates).reduce((acc, [fiat, rate]) => {
          acc[fiat] = {
            USD: rate
          }
          return acc
        }, {})
      }
    })

    await dbData.bulk({
      docs: Array.from(docsMap.values()).map(wasRatesDoc)
    })
  },
  engines: []
}

const asDeletedCouchDoc = asObject({
  _id: asString,
  _rev: asMaybe(asString),
  _deleted: asValue(true)
})
