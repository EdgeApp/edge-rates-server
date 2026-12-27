import {
  asArray,
  asEither,
  asMaybe,
  asNumber,
  asObject,
  asString,
  asUnknown
} from 'cleaners'
import { asCouchDoc, syncedDocument } from 'edge-server-tools'

import { coinrankEngine } from '../../../coinrankEngine'
import { config } from '../../../config'
import { coingeckoAssetsInternal } from '../../../providers/coingecko'
import type { AssetMap } from '../../../rates'
import { hsetAsync } from '../../../utils/dbUtils'
import { dateOnly, snooze, withTimeout } from '../../../utils/utils'
import { TOKEN_TYPES_KEY } from '../../constants'
import { makeSyncedDocumentOptions } from '../../syncedDocHelpers'
import {
  asCrossChainDoc,
  asNumberMap,
  asStringNullMap,
  asTokenMap,
  asTokenTypeMap,
  type CrossChainMapping,
  type NumberMap,
  type RateBuckets,
  type RateEngine,
  type RateProvider,
  type StringNullMap,
  type TokenMap,
  type TokenTypeMap,
  wasCrossChainDoc,
  wasExistingMappings
} from '../../types'
import {
  combineCrossChainMappings,
  createTokenId,
  expandReturnedCryptoRates,
  invertPlatformMapping,
  isCurrent,
  reduceRequestedCryptoRates,
  toCryptoKey
} from '../../utils'
import { dbSettings } from '../couch'
import {
  defaultPlatformPriority,
  defaultTokenTypes
} from '../edgerates/defaults'
import {
  coingeckoMainnetCurrencyMapping,
  coingeckoPlatformIdMapping
} from './defaultPluginIdMapping'
import { sweepHyperCoreLinks } from './hyperCoreLinks'

const requestTimeoutMs = 30 * 1000

const fetchCoingecko = async (
  input: RequestInfo,
  timeoutMs = requestTimeoutMs
): Promise<unknown> => {
  const headers = {
    'x-cg-pro-api-key': config.providers.coingeckopro.apiKey
  }
  let retryCount = 0
  while (true) {
    const reply = await withTimeout('coingecko', timeoutMs, async signal => {
      const response = await fetch(input, { headers, signal })
      if (response.status === 429) return { isLimited: true }
      if (!response.ok) {
        const message = await response.text()
        throw new Error(`coingecko failed to fetch: ${message}`)
      }
      const json: unknown = await response.json()
      return { isLimited: false, json }
    })

    if (reply.isLimited) {
      await snooze(1000)
      retryCount++
      if (retryCount > 2) {
        throw new Error('coingecko rate limit exceeded')
      }
      continue // retry
    }

    return reply.json
  }
}

export const asCoingeckoAssetResponse = asArray(
  // One malformed coin must not drop the whole list:
  asMaybe(
    asEither(
      asObject({
        id: asString,
        symbol: asString,
        name: asString,
        platforms: asObject(asUnknown)
      }),
      // The id tells which stored mappings to keep:
      asObject({ id: asString })
    )
  )
)

const asGeckoBulkUsdResponse = asObject(
  asObject({
    usd: asMaybe(asNumber)
  })
)

const asCoingeckoHistoricalUsdResponse = asObject({
  market_data: asObject({
    current_price: asObject({
      usd: asNumber
    })
  })
})

const createDefaultTokenMappings = (): TokenMap => {
  const out: TokenMap = {}

  // Add the mainnet currency mapping
  for (const [key, value] of Object.entries(coingeckoMainnetCurrencyMapping)) {
    if (value === null) continue
    out[key] = {
      id: value,
      displayName: key
    }
  }
  return out
}

let coingeckoTokenIdMap = createDefaultTokenMappings()

const manualTokenMappingsSyncDoc = syncedDocument(
  'coingecko',
  asTokenMap,
  makeSyncedDocumentOptions('coingecko', 'asTokenMap')
)
const automatedTokenMappingsSyncDoc = syncedDocument(
  'coingecko:automated',
  asTokenMap,
  makeSyncedDocumentOptions('coingecko:automated', 'asTokenMap')
)
const platformIdMappingSyncDoc = syncedDocument(
  'coingecko:platforms',
  asStringNullMap,
  makeSyncedDocumentOptions('coingecko:platforms', 'asStringNullMap')
)
export const coingeckoSyncedDocuments = [
  manualTokenMappingsSyncDoc,
  automatedTokenMappingsSyncDoc,
  platformIdMappingSyncDoc
] as const
manualTokenMappingsSyncDoc.onChange(manualMappings => {
  coingeckoTokenIdMap = {
    ...automatedTokenMappingsSyncDoc.doc,
    ...manualMappings
  }
})
automatedTokenMappingsSyncDoc.onChange(automatedMappings => {
  coingeckoTokenIdMap = {
    ...automatedMappings,
    ...manualTokenMappingsSyncDoc.doc
  }
})

interface CoingeckoSettings {
  platformPriority: NumberMap
  platforms: StringNullMap
  tokenTypes: TokenTypeMap
}

interface CoingeckoMappings {
  crossChainMapping: CrossChainMapping
  /** True if a coin's id was unreadable, so any unlisted id could be it. */
  hasUnknownId: boolean
  /** Every id we could read, even if the rest of the coin was malformed. */
  listedIds: Set<string>
  /** Coins with something we could not read, for lack of the right type. */
  skippedCount: number
  skippedIds: Set<string>
  /** Coins on a chain we support, plus the ones we could not read at all. */
  tokenCount: number
  uidMapping: TokenMap
}

/**
 * Maps every coin to an id on its best chain, and its other chains to that one.
 * The stored settings override the bundled defaults.
 */
export const buildCoingeckoMappings = (
  assets: ReturnType<typeof asCoingeckoAssetResponse>,
  stored: CoingeckoSettings
): CoingeckoMappings => {
  const uidMapping: TokenMap = {}
  const crossChainMapping: CrossChainMapping = {}
  const listedIds = new Set<string>()
  const skippedIds = new Set<string>()
  let hasUnknownId = false
  let skippedCount = 0
  let tokenCount = 0

  const tokenTypeMap: TokenTypeMap = {
    ...defaultTokenTypes,
    ...stored.tokenTypes
  }
  const pluginIds = invertPlatformMapping(
    coingeckoPlatformIdMapping,
    stored.platforms
  )
  const platformPriority: NumberMap = {
    ...defaultPlatformPriority,
    ...stored.platformPriority
  }
  const getPriority = (platform: string): number =>
    platformPriority[pluginIds.get(platform) ?? ''] ?? Number.MAX_SAFE_INTEGER

  for (const asset of assets) {
    if (asset == null) hasUnknownId = true
    else listedIds.add(asset.id)

    if (asset == null || !('platforms' in asset)) {
      ++skippedCount
      ++tokenCount
      if (asset != null) skippedIds.add(asset.id)
      continue
    }

    const sortedPlatforms = Object.entries(asset.platforms).sort(
      (a, b) => getPriority(a[0]) - getPriority(b[0])
    )

    let destAsset: { destChain: string; edgeTokenId: string } | undefined
    let hasToken = false
    let isSkipped = false

    for (const [platform, address] of sortedPlatforms) {
      if (address == null || address === '') continue

      const edgePluginId = pluginIds.get(platform)
      if (edgePluginId == null) continue

      hasToken = true
      if (typeof address !== 'string') {
        isSkipped = true
        continue
      }

      const tokenType = tokenTypeMap[edgePluginId]
      if (tokenType == null) continue

      try {
        const tokenId = createTokenId(tokenType, asset.symbol, address)
        if (tokenId == null) continue

        // Build cross-chain mappings and track the best platform
        if (destAsset == null) {
          destAsset = {
            destChain: edgePluginId,
            edgeTokenId: tokenId
          }
          // Create UID mapping for the best (first) platform
          uidMapping[toCryptoKey({ pluginId: edgePluginId, tokenId })] = {
            id: asset.id,
            displayName: asset.name
          }
        } else {
          crossChainMapping[`${edgePluginId}_${tokenId}`] = {
            sourceChain: edgePluginId,
            destChain: destAsset.destChain,
            currencyCode: asset.symbol,
            tokenId: destAsset.edgeTokenId
          }
        }
      } catch (error) {
        console.log('cross chain mapping error', platform, address, error)
        continue
      }
    }

    if (hasToken) ++tokenCount
    if (isSkipped) {
      ++skippedCount
      skippedIds.add(asset.id)
    }
  }

  return {
    crossChainMapping,
    hasUnknownId,
    listedIds,
    skippedCount,
    skippedIds,
    tokenCount,
    uidMapping
  }
}

/**
 * Replaces the previous sweep's entries with the new ones, but keeps the
 * previous entries that the new sweep missed because it could not read them.
 */
export const mergeCrossChainMappings = (opts: {
  isMissed: (mapping: CrossChainMapping[string]) => boolean
  previous: CrossChainMapping
  swept: CrossChainMapping
  uidMapping: TokenMap
}): CrossChainMapping => {
  const { isMissed, previous, swept, uidMapping } = opts
  const kept: CrossChainMapping = {}
  for (const [key, mapping] of Object.entries(previous)) {
    // An asset with its own id now must not point elsewhere:
    if (uidMapping[key] == null && isMissed(mapping)) kept[key] = mapping
  }
  return { ...kept, ...swept }
}

/** The parts of the `rates_settings` database that the sweep uses. */
interface SettingsDatabase {
  get: (id: string) => Promise<unknown>
  insert: (doc: any) => Promise<unknown>
}

/** Reads the CoinGecko coin list into the `:automated` settings documents. */
export const sweepTokenMappings = async (
  db: SettingsDatabase,
  timeoutMs = requestTimeoutMs
): Promise<void> => {
  // A stalled read must not stop the later sweeps:
  const getDoc = async (id: string): Promise<unknown> =>
    await withTimeout(`rates_settings ${id}`, timeoutMs, async () => {
      return await db.get(id)
    })

  const json = await fetchCoingecko(
    `${config.providers.coingeckopro.uri}/api/v3/coins/list?include_platform=true`,
    timeoutMs
  )
  const data = asCoingeckoAssetResponse(json)
  const tokenTypes = asCouchDoc(asTokenTypeMap)(await getDoc(TOKEN_TYPES_KEY))
  const platformPriority = asCouchDoc(asNumberMap)(
    await getDoc('platformPriority')
  )

  const crossChainStoredDoc = asCrossChainDoc(await getDoc('crosschain'))

  const stored = {
    platformPriority: platformPriority.doc,
    platforms: platformIdMappingSyncDoc.doc,
    tokenTypes: tokenTypes.doc
  }
  const sweep = buildCoingeckoMappings(data, stored)
  if (sweep.skippedCount > 0) {
    console.error(
      `coingecko sweep skipped ${sweep.skippedCount} of ${sweep.tokenCount} coins`
    )
  }
  // A changed reply format must not replace the stored mappings:
  if (sweep.skippedCount >= sweep.tokenCount / 2) {
    throw new Error('coingecko coin list has an unknown format')
  }

  const uidMapping: TokenMap = {
    ...createDefaultTokenMappings(),
    ...sweep.uidMapping
  }

  const links = await sweepHyperCoreLinks({
    crossChainMapping: combineCrossChainMappings(
      sweep.crossChainMapping,
      crossChainStoredDoc.doc
    ),
    stored,
    timeoutMs,
    uidMapping: { ...uidMapping, ...manualTokenMappingsSyncDoc.doc }
  })

  const previousTokenMappings = automatedTokenMappingsSyncDoc.doc
  const combinedTokenMappings: TokenMap = {
    ...previousTokenMappings,
    ...uidMapping
  }

  await db.insert(
    wasExistingMappings({
      id: automatedTokenMappingsSyncDoc.id,
      rev: automatedTokenMappingsSyncDoc.rev,
      doc: combinedTokenMappings
    })
  )

  const crossChainAutoDocument = await getDoc('crosschain:automated')
  const crossChainAutoDoc = asCrossChainDoc(crossChainAutoDocument)
  await db.insert(
    wasCrossChainDoc({
      id: crossChainAutoDoc.id,
      rev: crossChainAutoDoc.rev,
      doc: mergeCrossChainMappings({
        // A skipped coin's entries point at the asset that has the coin's id:
        isMissed: ({ destChain, sourceChain, tokenId }) => {
          if (!links.isComplete && sourceChain === 'hypercore') return true
          const key = toCryptoKey({ pluginId: destChain, tokenId })
          const uid = previousTokenMappings[key]
          if (uid == null) return false
          return (
            sweep.skippedIds.has(uid.id) ||
            (sweep.hasUnknownId && !sweep.listedIds.has(uid.id))
          )
        },
        previous: crossChainAutoDoc.doc,
        swept: { ...links.mapping, ...sweep.crossChainMapping },
        uidMapping
      })
    })
  )
}

const tokenMapping: RateEngine = async () => {
  await sweepTokenMappings(dbSettings)
}

const getCurrentRates = async (ids: Set<string>): Promise<NumberMap> => {
  const out: NumberMap = {}
  try {
    const json = await fetchCoingecko(
      `${
        config.providers.coingeckopro.uri
      }/api/v3/simple/price?ids=${Array.from(ids).join(',')}&vs_currencies=usd`
    )
    const data = asGeckoBulkUsdResponse(json)
    for (const [key, value] of Object.entries(data)) {
      if (value.usd != null) {
        out[key] = value.usd
      }
    }
  } catch (e) {
    console.error('coingecko current query error:', e)
  }
  return out
}

const toCoinGeckoDate = (date: string): string => {
  const [year, month, day] = dateOnly(date).split('-')
  return `${day}-${month}-${year}`
}

const getHistoricalRates = async (
  ids: Set<string>,
  date: string
): Promise<NumberMap> => {
  const coingeckoDate = toCoinGeckoDate(date)

  const out: NumberMap = {}
  const promises: Array<Promise<void>> = []
  ids.forEach(id => {
    promises.push(
      fetchCoingecko(
        `${config.providers.coingeckopro.uri}/api/v3/coins/${id}/history?date=${coingeckoDate}`
      )
        .then(json => {
          const data = asMaybe(asCoingeckoHistoricalUsdResponse)(json)
          if (data != null) {
            out[id] = data.market_data.current_price.usd
          }
        })
        .catch(e => {
          console.error('coingecko historical query error:', e)
        })
    )
  })
  await Promise.all(promises)

  return out
}

const coingeckoAssetsEngine: RateEngine = async () => {
  const assets = await coingeckoAssetsInternal(3000)
  const assetMap: AssetMap = {}
  for (const asset of assets) {
    const currencyCode = asset.symbol.toUpperCase()
    const { id } = asset
    assetMap[currencyCode] ??= id
  }
  await hsetAsync('coingeckoassets', assetMap)
}

export const coingecko: RateProvider = {
  providerId: 'coingecko',
  type: 'api',
  documents: [
    {
      name: 'rates_settings',
      templates: {
        coingecko: createDefaultTokenMappings(),
        'coingecko:automated': createDefaultTokenMappings(),
        'coingecko:platforms': coingeckoPlatformIdMapping
      },
      syncedDocuments: [...coingeckoSyncedDocuments]
    }
  ],
  getCryptoRates: async ({ targetFiat, requestedRates }, rightNow) => {
    if (targetFiat !== 'USD' || config.providers.coingeckopro.apiKey === '') {
      return {
        foundRates: new Map(),
        requestedRates
      }
    }

    const rateBuckets = reduceRequestedCryptoRates(
      requestedRates,
      rightNow,
      coingeckoTokenIdMap
    )

    const allResults: RateBuckets = new Map()
    const promises: Array<Promise<void>> = []
    rateBuckets.forEach((ids, date) => {
      if (isCurrent(new Date(date), rightNow)) {
        promises.push(
          getCurrentRates(ids).then(results => {
            allResults.set(date, results)
          })
        )
      } else {
        promises.push(
          getHistoricalRates(ids, date).then(results => {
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
      coingeckoTokenIdMap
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
    },
    {
      frequency: 120,
      engine: async () => {
        await coinrankEngine(true)
      }
    },
    {
      frequency: 'day',
      engine: coingeckoAssetsEngine
    }
  ]
}
