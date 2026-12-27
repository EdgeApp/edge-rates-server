import type { SyncedDocument } from 'edge-server-tools'
import type nano from 'nano'

import {
  FIVE_MINUTES,
  FIVE_SECONDS,
  ONE_MINUTE,
  TWENTY_FOUR_HOURS
} from './constants'
import { defaultCrossChainMapping } from './providers/edgerates/defaults'
import type {
  CrossChainMapping,
  CryptoRateMap,
  DateBuckets,
  EdgeAsset,
  EdgeTokenId,
  FiatRateMap,
  RateBuckets,
  StringNullMap,
  TokenMap
} from './types'

export const toCryptoKey = (asset: EdgeAsset): string => {
  let tokenIdString = ''
  if (asset.tokenId != null) {
    tokenIdString = `_${asset.tokenId}`
  }
  return `${asset.pluginId}${tokenIdString}`
}
export const fromCryptoKey = (key: string): EdgeAsset => {
  const [pluginId, tokenId] = key.split('_') as [string, string?]
  return { pluginId, tokenId }
}

/**
 * Inverts a pluginId -> platform map. The settings documents keep the contents
 * they were created with, so chains added since then come from the bundled map.
 * A stored value wins, and a stored null turns a bundled chain off.
 */
export const invertPlatformMapping = (
  bundled: StringNullMap,
  stored: StringNullMap
): Map<string, string> => {
  const out = new Map<string, string>()
  for (const [pluginId, platform] of Object.entries(bundled)) {
    if (platform != null && !(pluginId in stored)) out.set(platform, pluginId)
  }
  // These go last, to win a platform that a bundled chain also names:
  for (const [pluginId, platform] of Object.entries(stored)) {
    if (platform != null) out.set(platform, pluginId)
  }
  return out
}

/**
 * The stored `crosschain` document wins over the bundled defaults, which win
 * over the daily sweep. To turn a bundled entry off, store an entry that points
 * the asset at itself. Deleting the stored entry brings the bundled one back.
 *
 * The router follows one mapping, so a bundled entry whose destination is itself
 * mapped points at the final asset. A new settings database starts with a copy
 * of the bundled entries, so a stored copy counts as bundled.
 */
export const combineCrossChainMappings = (
  automated: CrossChainMapping,
  stored: CrossChainMapping
): CrossChainMapping => {
  const combined: CrossChainMapping = {
    ...automated,
    ...defaultCrossChainMapping,
    ...stored
  }
  const out = { ...combined }
  for (const [key, bundled] of Object.entries(defaultCrossChainMapping)) {
    const { destChain, tokenId } = combined[key]
    if (destChain !== bundled.destChain || tokenId !== bundled.tokenId) continue

    const next = combined[toCryptoKey({ pluginId: destChain, tokenId })]
    if (next == null) continue
    out[key] = {
      ...combined[key],
      destChain: next.destChain,
      tokenId: next.tokenId
    }
  }
  return out
}

// Create a tokenId from a contract address and currency code.
export const createTokenId = (
  pluginType: string | null,
  currencyCode: string,
  contractAddress?: string
): EdgeTokenId => {
  switch (pluginType) {
    // Use contract address as-is:
    case 'simple': {
      if (contractAddress != null) {
        return contractAddress
      }
      return null
    }

    // EVM token support:
    case 'evm': {
      if (contractAddress != null) {
        return contractAddress.toLowerCase().replace(/^0x/, '')
      }
      return null
    }

    // Cosmos token support:
    case 'cosmos': {
      if (contractAddress != null) {
        // Regexes inspired by a general regex in https://github.com/cosmos/cosmos-sdk
        // Broken up to more tightly enforce the rules for each type of asset so the entered value matches what a node would expect
        const ibcDenomRegex = /^ibc\/[0-9A-F]{64}$/
        const nativeDenomRegex = /^(?!ibc)[a-z][a-z0-9/]{2,127}/

        if (
          contractAddress == null ||
          (!ibcDenomRegex.test(contractAddress) &&
            !nativeDenomRegex.test(contractAddress))
        ) {
          throw new Error('Invalid contract address')
        }

        return contractAddress.toLowerCase().replace(/\//g, '')
      }
      return null
    }

    // XRP token support:
    case 'xrpl': {
      if (contractAddress != null) {
        let currency: string
        if (currencyCode.length > 3) {
          const hexCode = Buffer.from(currencyCode, 'utf8').toString('hex')
          currency = hexCode.toUpperCase().padEnd(40, '0')
        } else {
          currency = currencyCode
        }

        return `${currency}-${contractAddress}`
      }
      return null
    }

    // Sui token support:
    case 'colon-delimited': {
      if (contractAddress != null) {
        return contractAddress.replace(/:/g, '')
      }
      return null
    }

    case 'lowercase': {
      if (contractAddress != null) {
        return contractAddress.toLowerCase()
      }
      return null
    }

    default: {
      // No token support:
      if (contractAddress != null) {
        // these chains don't support tokens
        throw new Error('Tokens are not supported for this chain')
      }
      return null
    }
  }
}

// Ignore requests with a future time with an allowance for clients that are close enough
const isFutureTime = ({
  rateDate,
  rightNow,
  fuzzFactor = 0
}: {
  rateDate: Date
  rightNow: Date
  fuzzFactor?: number
}): boolean => {
  const fuzzyFutureThreshold = new Date(rightNow.getTime() + fuzzFactor)
  return rateDate > fuzzyFutureThreshold
}

// These functions reduce requested rates into buckets based on the date that
// the providers can handle efficiently. The rates returned by the providers
// can then be rematched with the requested rates
export const reduceRequestedCryptoRates = (
  requestedRates: CryptoRateMap,
  rightNow: Date,
  mapping?: TokenMap
): DateBuckets => {
  const buckets: DateBuckets = new Map()

  requestedRates.forEach(rate => {
    if (
      isFutureTime({
        rateDate: rate.isoDate,
        rightNow,
        fuzzFactor: ONE_MINUTE
      })
    ) {
      return
    }

    const rateTime = rate.isoDate.getTime()

    // Current rates (< five minutes old) use minute precision and historical rates use five minutes
    const intervalMs =
      rightNow.getTime() - rateTime < FIVE_MINUTES ? ONE_MINUTE : FIVE_MINUTES

    // Floor to the start of the interval bucket
    const bucketTime = Math.floor(rateTime / intervalMs) * intervalMs
    const bucketKey = new Date(bucketTime).toISOString()
    const bucket = buckets.get(bucketKey) ?? new Set()

    let id: string | undefined
    if (mapping == null) {
      id = toCryptoKey(rate.asset)
    } else {
      id = mapping[toCryptoKey(rate.asset)]?.id
    }

    if (id != null) {
      bucket.add(id)
      buckets.set(bucketKey, bucket)
    }
  })

  return buckets
}

export const expandReturnedCryptoRates = (
  requestedRates: CryptoRateMap,
  rightNow: Date,
  returnedRates: RateBuckets,
  mapping?: TokenMap
): { foundRates: CryptoRateMap; requestedRates: CryptoRateMap } => {
  const foundRates: CryptoRateMap = new Map()
  const missingRates: CryptoRateMap = new Map()

  requestedRates.forEach((rate, key) => {
    const rateTime = rate.isoDate.getTime()

    // Current rates (< five minutes old) use minute precision and historical rates use five minutes
    const intervalMs =
      rightNow.getTime() - rateTime < FIVE_MINUTES ? ONE_MINUTE : FIVE_MINUTES

    // Floor to the start of the interval bucket
    const bucketTime = Math.floor(rateTime / intervalMs) * intervalMs
    const bucketKey = new Date(bucketTime).toISOString()
    const bucket = returnedRates.get(bucketKey) ?? {}

    let id: string | undefined
    if (mapping == null) {
      id = toCryptoKey(rate.asset)
    } else {
      id = mapping[toCryptoKey(rate.asset)]?.id
    }

    if (id == null) {
      missingRates.set(key, rate)
      return
    }

    const exchangeRate: number | undefined = bucket[id]
    if (exchangeRate != null) {
      foundRates.set(key, { ...rate, rate: exchangeRate })
    } else {
      missingRates.set(key, rate)
    }
  })

  return { foundRates, requestedRates: missingRates }
}

export const reduceRequestedFiatRates = (
  requestedRates: FiatRateMap,
  rightNow: Date
): DateBuckets => {
  const buckets: DateBuckets = new Map()

  requestedRates.forEach(rate => {
    if (
      isFutureTime({
        rateDate: rate.isoDate,
        rightNow,
        fuzzFactor: ONE_MINUTE
      })
    ) {
      return
    }

    const rateTime = rate.isoDate.getTime()

    // Floor to the start of the interval bucket
    const bucketTime =
      Math.floor(rateTime / TWENTY_FOUR_HOURS) * TWENTY_FOUR_HOURS
    const bucketKey = new Date(bucketTime).toISOString()
    const bucket = buckets.get(bucketKey) ?? new Set()

    bucket.add(rate.fiatCode)
    buckets.set(bucketKey, bucket)
  })

  return buckets
}

export const expandReturnedFiatRates = (
  requestedRates: FiatRateMap,
  returnedRates: RateBuckets
): { foundRates: FiatRateMap; requestedRates: FiatRateMap } => {
  const foundRates: FiatRateMap = new Map()
  const missingRates: FiatRateMap = new Map()

  requestedRates.forEach((rate, key) => {
    const rateTime = rate.isoDate.getTime()

    // Floor to the start of the interval bucket
    const bucketTime =
      Math.floor(rateTime / TWENTY_FOUR_HOURS) * TWENTY_FOUR_HOURS
    const bucketKey = new Date(bucketTime).toISOString()
    const bucket = returnedRates.get(bucketKey) ?? {}

    const exchangeRate: number | undefined = bucket[rate.fiatCode]
    if (exchangeRate != null) {
      foundRates.set(key, { ...rate, rate: exchangeRate })
    } else {
      missingRates.set(key, rate)
    }
  })

  return { foundRates, requestedRates: missingRates }
}

// This function breaks apart the requested rates into buckets of the given interval.
type UpdateBuckets = Map<string, Record<string, number>>
export const groupCryptoRatesByTime = (
  requestedRates: CryptoRateMap,
  rightNow: Date
): UpdateBuckets => {
  const buckets: UpdateBuckets = new Map()
  const rightNowMs = new Date().getTime()

  requestedRates.forEach(cryptoRate => {
    if (cryptoRate.rate == null) return

    if (
      isFutureTime({
        rateDate: cryptoRate.isoDate,
        rightNow
      })
    ) {
      return
    }

    const rateTime = cryptoRate.isoDate.getTime()

    // Current rates (< five minutes old) use minute precision and historical rates use five minutes
    const intervalMs =
      rightNowMs - rateTime < FIVE_MINUTES ? ONE_MINUTE : FIVE_MINUTES

    // Floor to the start of the interval bucket
    const bucketTime = Math.floor(rateTime / intervalMs) * intervalMs
    const bucketKey = new Date(bucketTime).toISOString()
    const bucket = buckets.get(bucketKey) ?? {}
    bucket[toCryptoKey(cryptoRate.asset)] = cryptoRate.rate
    buckets.set(bucketKey, bucket)
  })

  return buckets
}

export const groupFiatRatesByTime = (
  requestedRates: FiatRateMap,
  rightNow: Date
): UpdateBuckets => {
  const buckets: UpdateBuckets = new Map()

  requestedRates.forEach(fiatRate => {
    if (fiatRate.rate == null) return

    if (
      isFutureTime({
        rateDate: fiatRate.isoDate,
        rightNow
      })
    ) {
      return
    }

    const rateTime = fiatRate.isoDate.getTime()

    // Floor to the start of the interval bucket
    const bucketTime =
      Math.floor(rateTime / TWENTY_FOUR_HOURS) * TWENTY_FOUR_HOURS
    const bucketKey = new Date(bucketTime).toISOString()
    const bucket = buckets.get(bucketKey) ?? {}
    bucket[fiatRate.fiatCode] = fiatRate.rate
    buckets.set(bucketKey, bucket)
  })

  return buckets
}

// This helps providers determine which endpoint to use for the date requested.
// For providers that only look up current rates, they would use this to ignore
// historical requests.
export const isCurrent = (
  isoDate: Date,
  rightNow: Date,
  intervalMs: number = ONE_MINUTE
): boolean => {
  const requestedDate = isoDate.getTime()
  const rightNowMs = rightNow.getTime()
  if (requestedDate > rightNowMs || requestedDate + intervalMs < rightNowMs) {
    return false
  }
  return true
}
export const isCurrentFiat = (isoDate: Date, rightNow: Date): boolean =>
  isCurrent(isoDate, rightNow, TWENTY_FOUR_HOURS)

/**
 * Create an interval to manually refresh the synced document.
 * This is a workaround in case we lose the connection to the CouchDB changes feed.
 */
export const create30MinuteSyncInterval = (
  syncedDocument: SyncedDocument<unknown>,
  db: nano.DocumentScope<any>
): void => {
  setInterval(() => {
    syncedDocument.sync(db).catch((e: unknown) => {
      console.error('interval sync error', syncedDocument.id, e)
    })
  }, 30 * ONE_MINUTE)
}

/**
 * Retry a synced document that failed its initial load, backing off from five
 * seconds up to five minutes, until it loads.
 *
 * `isLoaded` distinguishes a sync that resolved from one that actually loaded.
 * `syncedDocument.sync()` resolves after inserting an empty document when none
 * existed, and that insert is durable, so a document that is not allowed to be
 * empty would otherwise stop retrying while still empty and never recover.
 * Documents that may legitimately be empty can leave it unset.
 *
 * The 30 minute interval above is too coarse to recover from a dependency that
 * is only slow to start. A package upgrade that restarts CouchDB and this
 * process at the same time makes the bootstrap sync lose the race, which would
 * otherwise leave the document empty for up to half an hour.
 */
export const retrySyncUntilLoaded = (
  syncedDocument: SyncedDocument<unknown>,
  db: nano.DocumentScope<any>,
  isLoaded: () => boolean = () => true
): void => {
  let delay = FIVE_SECONDS

  const attempt = (): void => {
    setTimeout(() => {
      syncedDocument.sync(db).then(
        () => {
          if (!isLoaded()) {
            console.error(
              'synced doc sync resolved but loaded nothing',
              syncedDocument.id
            )
            delay = Math.min(delay * 2, FIVE_MINUTES)
            attempt()
            return
          }
          console.log('recovered synced doc', syncedDocument.id)
        },
        (e: unknown) => {
          console.error('retry sync error', syncedDocument.id, e)
          delay = Math.min(delay * 2, FIVE_MINUTES)
          attempt()
        }
      )
    }, delay)
  }

  attempt()
}
