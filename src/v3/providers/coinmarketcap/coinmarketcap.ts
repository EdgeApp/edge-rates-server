import {
  asArray,
  asEither,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asString
} from 'cleaners'
import { asCouchDoc, syncedDocument } from 'edge-server-tools'

import { config } from '../../../config'
import { daysBetween, snooze } from '../../../utils/utils'
import { FIVE_MINUTES, TOKEN_TYPES_KEY } from '../../constants'
import { makeSyncedDocumentOptions } from '../../syncedDocHelpers'
import {
  asStringNullMap,
  asTokenMap,
  asTokenTypeMap,
  type NumberMap,
  type RateBuckets,
  type RateEngine,
  type RateProvider,
  type StringNullMap,
  type TokenMap,
  type TokenTypeMap,
  wasExistingMappings
} from '../../types'
import {
  createTokenId,
  expandReturnedCryptoRates,
  invertPlatformMapping,
  isCurrent,
  reduceRequestedCryptoRates,
  toCryptoKey
} from '../../utils'
import { dbSettings } from '../couch'
import { defaultTokenTypes } from '../edgerates/defaults'
import {
  coinmarketcapMainnetCurrencyMapping,
  coinmarketcapPlatformIdMapping
} from './defaultPluginIdMapping'

const fetchCoinmarketcap = async (
  input: RequestInfo,
  init: RequestInit = {}
): Promise<unknown> => {
  const headers = {
    'X-CMC_PRO_API_KEY': config.providers.coinMarketCapHistorical.apiKey
  }
  let retryCount = 0
  while (true) {
    const response = await fetch(input, { headers, ...init })
    if (!response.ok) {
      const message = await response.text()

      if (message.includes(`"error_code": 1008`)) {
        await snooze(1000) // rate limits reset every minute
        retryCount++
        if (retryCount > 2) {
          throw new Error('coinmarketcap rate limit exceeded')
        }
        continue // retry
      }

      throw new Error(`Coinmarketcap failed to fetch: ${message}`)
    }

    const json = await response.json()
    return json
  }
}

export const asCoinMarketCapAssetResponse = asObject({
  data: asArray(
    // One malformed coin must not drop the whole list:
    asMaybe(
      asObject({
        id: asNumber, // 1839,
        // "rank": 3,
        name: asString, // "Binance Coin",
        symbol: asString, // "BNB",
        // slug: asString, // "binance-coin",
        // "is_active": 1,
        // "first_historical_data": "2017-07-25T04:30:05.000Z",
        // "last_historical_data": "2020-05-05T20:44:02.000Z",
        platform: asEither(
          asNull,
          asObject({
            id: asNumber, // 1027,
            // name: asString, // "Ethereum",
            // "symbol": "ETH",
            // slug: asString, // "ethereum",
            token_address: asString // "0xB8c77482e45F1F44dE1745F52C74426C631bDD52"
          })
        )
      })
    )
  )
})

const asCoinMarketCapCurrentQuotes = asObject({
  data: asObject(
    asObject({
      quote: asObject({
        USD: asObject({ price: asEither(asNumber, asNull) })
      })
    })
  )
})

// still has that caveat where one rate changes the return object
const asCoinMarketCapHistoricalQuotes = asObject({
  data: asObject(
    asObject({
      quotes: asArray(
        asObject({
          timestamp: asString,
          quote: asObject(
            asObject({
              price: asNumber
            })
          )
        })
      )
    })
  )
})

const createDefaultTokenMappings = (): TokenMap => {
  const out: TokenMap = {}

  // Add the mainnet currency mapping
  for (const [key, value] of Object.entries(
    coinmarketcapMainnetCurrencyMapping
  )) {
    if (value === null) continue
    out[key] = {
      id: value,
      displayName: key
    }
  }
  return out
}

let coinmarketcapTokenIdMap = createDefaultTokenMappings()

const userTokenMappingsSyncDoc = syncedDocument(
  'coinmarketcap',
  asTokenMap,
  makeSyncedDocumentOptions('coinmarketcap', 'asTokenMap')
)
const automatedTokenMappingsSyncDoc = syncedDocument(
  'coinmarketcap:automated',
  asTokenMap,
  makeSyncedDocumentOptions('coinmarketcap:automated', 'asTokenMap')
)
const platformIdMappingSyncDoc = syncedDocument(
  'coinmarketcap:platforms',
  asStringNullMap,
  makeSyncedDocumentOptions('coinmarketcap:platforms', 'asStringNullMap')
)
export const coinmarketcapSyncedDocuments = [
  userTokenMappingsSyncDoc,
  automatedTokenMappingsSyncDoc,
  platformIdMappingSyncDoc
] as const
userTokenMappingsSyncDoc.onChange(userMappings => {
  coinmarketcapTokenIdMap = {
    ...automatedTokenMappingsSyncDoc.doc,
    ...userMappings
  }
})
automatedTokenMappingsSyncDoc.onChange(autoMappings => {
  coinmarketcapTokenIdMap = {
    ...autoMappings,
    ...userTokenMappingsSyncDoc.doc
  }
})

/** The stored settings override the bundled defaults. */
export const buildCoinmarketcapMapping = (
  assets: ReturnType<typeof asCoinMarketCapAssetResponse>['data'],
  stored: { platforms: StringNullMap; tokenTypes: TokenTypeMap }
): { mapping: TokenMap; skippedCount: number } => {
  const mapping: TokenMap = {}
  let skippedCount = 0

  const tokenTypeMap: TokenTypeMap = {
    ...defaultTokenTypes,
    ...stored.tokenTypes
  }
  const pluginIds = invertPlatformMapping(
    coinmarketcapPlatformIdMapping,
    stored.platforms
  )

  for (const asset of assets) {
    if (asset == null) {
      ++skippedCount
      continue
    }
    if (asset.platform == null) continue
    const pluginId = pluginIds.get(asset.platform.id.toString())
    if (pluginId == null) continue

    try {
      const tokenId = createTokenId(
        tokenTypeMap[pluginId],
        asset.symbol,
        asset.platform.token_address
      )
      if (tokenId == null) continue

      mapping[toCryptoKey({ pluginId, tokenId })] = {
        id: asset.id.toString(),
        displayName: asset.name
      }
    } catch (e) {
      // skip assets that we cannot create token id for
    }
  }

  return { mapping, skippedCount }
}

const tokenMapping: RateEngine = async () => {
  const json = await fetchCoinmarketcap(
    `${config.providers.coinMarketCapHistorical.uri}/v1/cryptocurrency/map?aux=platform`
  )
  const { data } = asCoinMarketCapAssetResponse(json)
  const tokenTypes = asCouchDoc(asTokenTypeMap)(
    await dbSettings.get(TOKEN_TYPES_KEY)
  )

  const { mapping, skippedCount } = buildCoinmarketcapMapping(data, {
    platforms: platformIdMappingSyncDoc.doc,
    tokenTypes: tokenTypes.doc
  })
  if (skippedCount > 0) {
    console.error(
      `coinmarketcap sweep skipped ${skippedCount} of ${data.length} coins`
    )
  }

  const combinedTokenMappings: TokenMap = {
    ...automatedTokenMappingsSyncDoc.doc,
    ...createDefaultTokenMappings(),
    ...mapping
  }

  await dbSettings.insert(
    wasExistingMappings({
      id: automatedTokenMappingsSyncDoc.id,
      rev: automatedTokenMappingsSyncDoc.rev,
      doc: combinedTokenMappings
    })
  )
}

const getCurrentRates = async (ids: Set<string>): Promise<NumberMap> => {
  const out: NumberMap = {}
  try {
    const json = await fetchCoinmarketcap(
      `${
        config.providers.coinMarketCapHistorical.uri
      }/v2/cryptocurrency/quotes/latest?id=${Array.from(ids).join(
        ','
      )}&skip_invalid=true&convert=USD`
    )
    const data = asCoinMarketCapCurrentQuotes(json)
    for (const [key, value] of Object.entries(data.data)) {
      if (value.quote.USD.price != null) {
        out[key] = value.quote.USD.price
      }
    }
  } catch (e) {
    console.error('coinmarketcap current query error:', e)
  }
  return out
}
const getHistoricalRates = async (
  ids: Set<string>,
  date: string,
  rightNow: Date
): Promise<NumberMap> => {
  const out: NumberMap = {}

  const { maxHistoricalMonths } = config.providers.coinMarketCapHistorical
  const oldestAllowed = new Date(Date.now())
  oldestAllowed.setMonth(oldestAllowed.getMonth() - maxHistoricalMonths)
  if (new Date(date) < oldestAllowed) {
    return out
  }

  const days = daysBetween(new Date(date), rightNow)

  // If we're querying a date more than 3 months in the past, use
  // daily average
  const interval = days > 90 ? 'daily' : '5m'

  // Coinmarketcap returns a slightly different format for requests
  // with just a single id. We add two ids to avoid sending duplicates.
  if (ids.size === 1) {
    ids.add('1') // bitcoin
    ids.add('1027') // ethereum
  }

  try {
    const json = await fetchCoinmarketcap(
      `${
        config.providers.coinMarketCapHistorical.uri
      }/v2/cryptocurrency/quotes/historical?id=${Array.from(ids).join(
        ','
      )}&time_start=${date}&count=1&interval=${interval}&skip_invalid=true&convert=USD`
    )

    const data = asCoinMarketCapHistoricalQuotes(json)
    for (const [key, value] of Object.entries(data.data)) {
      if (value.quotes.length === 0) continue
      out[key] = value.quotes[0].quote.USD.price
    }
  } catch (e) {
    console.error('coinmarketcap historical query error:', e)
  }
  return out
}

export const coinmarketcap: RateProvider = {
  providerId: 'coinmarketcap',
  type: 'api',
  documents: [
    {
      name: 'rates_settings',
      templates: {
        coinmarketcap: createDefaultTokenMappings(),
        'coinmarketcap:automated': createDefaultTokenMappings(),
        'coinmarketcap:platforms': coinmarketcapPlatformIdMapping
      },
      syncedDocuments: [...coinmarketcapSyncedDocuments]
    }
  ],
  getCryptoRates: async ({ targetFiat, requestedRates }, rightNow) => {
    if (targetFiat !== 'USD') {
      return {
        foundRates: new Map(),
        requestedRates
      }
    }

    const rateBuckets = reduceRequestedCryptoRates(
      requestedRates,
      rightNow,
      coinmarketcapTokenIdMap
    )

    const allResults: RateBuckets = new Map()
    const promises: Array<Promise<void>> = []
    rateBuckets.forEach((ids, date) => {
      if (isCurrent(new Date(date), rightNow, FIVE_MINUTES)) {
        promises.push(
          getCurrentRates(ids).then(results => {
            allResults.set(date, results)
          })
        )
      } else {
        promises.push(
          getHistoricalRates(ids, date, rightNow).then(results => {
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
      coinmarketcapTokenIdMap
    )

    return {
      foundRates: out.foundRates,
      requestedRates: out.requestedRates
    }
  },
  engines: [
    {
      frequency: 'day',
      engine: tokenMapping
    }
  ]
}
