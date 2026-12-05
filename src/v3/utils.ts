import type { SyncedDocument } from 'edge-server-tools'
import type nano from 'nano'

import {
  FIVE_MINUTES,
  FIVE_SECONDS,
  ONE_MINUTE,
  TWENTY_FOUR_HOURS
} from './constants'
import type {
  CryptoRateMap,
  DateBuckets,
  EdgeAsset,
  EdgeTokenId,
  FiatRateMap,
  RateBuckets,
  TokenMap
} from './types'

/**
 * A crypto key names an asset in stored rates and mappings: the pluginId alone
 * for a native asset, or `<pluginId>_<tokenId>` for a token. A pluginId never
 * contains `_`, but a tokenId may, so a key splits at its first `_`.
 */
export const toCryptoKey = (asset: EdgeAsset): string => {
  let tokenIdString = ''
  if (asset.tokenId != null) {
    tokenIdString = `_${asset.tokenId}`
  }
  return `${asset.pluginId}${tokenIdString}`
}
export const fromCryptoKey = (key: string): EdgeAsset => {
  const separator = key.indexOf('_')
  if (separator < 0) return { pluginId: key, tokenId: null }
  return {
    pluginId: key.slice(0, separator),
    tokenId: key.slice(separator + 1)
  }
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

    // TON jetton support:
    case 'ton': {
      if (contractAddress != null) {
        return toTonJettonTokenId(contractAddress)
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

/**
 * Convert a TON address to Edge's tokenId for a jetton: the bounceable,
 * url-safe, mainnet friendly form of the jetton master address.
 *
 * Accepts the raw form `<workchain>:<64 hex digits>`, or the 48 character
 * friendly form in standard or url-safe base64, bounceable or not, with or
 * without the testnet flag. A friendly address is 36 bytes: a tag byte, the
 * workchain as a signed byte, the 32 byte account hash, and a big-endian
 * CRC16-XMODEM checksum of the first 34 bytes.
 */
const toTonJettonTokenId = (address: string): string => {
  const bounceableTag = 0x11
  const nonBounceableTag = 0x51
  const testnetFlag = 0x80

  const bytes = Buffer.alloc(36)
  const raw = /^(-?\d{1,3}):([0-9a-fA-F]{64})$/.exec(address)
  if (raw != null) {
    const workchain = Number(raw[1])
    if (workchain < -128 || workchain > 127) {
      throw new Error('Invalid TON address workchain')
    }
    bytes.writeInt8(workchain, 1)
    Buffer.from(raw[2], 'hex').copy(bytes, 2)
  } else {
    // Node decodes both base64 alphabets, and 48 characters hold 36 bytes:
    if (!/^[A-Za-z0-9+/_-]{48}$/.test(address)) {
      throw new Error('Invalid TON address')
    }
    const friendly = Buffer.from(address, 'base64')
    if (crc16Xmodem(friendly.subarray(0, 34)) !== friendly.readUInt16BE(34)) {
      throw new Error('Invalid TON address checksum')
    }
    const tag = friendly[0] & ~testnetFlag
    if (tag !== bounceableTag && tag !== nonBounceableTag) {
      throw new Error('Invalid TON address tag')
    }
    friendly.copy(bytes, 1, 1, 34)
  }

  bytes[0] = bounceableTag
  bytes.writeUInt16BE(crc16Xmodem(bytes.subarray(0, 34)), 34)
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_')
}

/**
 * CRC-16/XMODEM: polynomial 0x1021, zero initial value, no reflection.
 */
const crc16Xmodem = (bytes: Uint8Array): number => {
  let crc = 0
  for (const byte of bytes) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit++) {
      const carry = (crc & 0x8000) !== 0
      crc = (crc << 1) & 0xffff
      if (carry) crc ^= 0x1021
    }
  }
  return crc
}
