import {
  asArray,
  asEither,
  asMaybe,
  asNull,
  asObject,
  asString,
  asUnknown
} from 'cleaners'

import { config } from '../../../config'
import { withTimeout } from '../../../utils/utils'
import type {
  CrossChainMapping,
  StringNullMap,
  TokenMap,
  TokenTypeMap
} from '../../types'
import { createTokenId, toCryptoKey } from '../../utils'
import { defaultTokenTypes } from '../edgerates/defaults'
import { coingeckoPlatformIdMapping } from './defaultPluginIdMapping'

const asSpotMeta = asObject({ tokens: asArray(asUnknown) })

const asSpotToken = asObject({
  name: asString,
  tokenId: asString,
  evmContract: asEither(asNull, asObject({ address: asString }))
})

/** A HyperCore token and the HyperEVM contract it converts to and from. */
interface HyperCoreLink {
  currencyCode: string
  hyperCoreAddress: string
  hyperEvmAddress: string
}

export const parseHyperCoreLinks = (
  raw: unknown
): { links: HyperCoreLink[]; skippedCount: number } => {
  const { tokens } = asSpotMeta(raw)
  if (tokens.length === 0) throw new Error('hyperliquid listed no tokens')

  const links: HyperCoreLink[] = []
  let skippedCount = 0
  for (const rawToken of tokens) {
    const token = asMaybe(asSpotToken)(rawToken)
    if (token == null) {
      ++skippedCount
      continue
    }
    // Most tokens have no contract, and nothing to link:
    if (token.evmContract == null) continue
    links.push({
      currencyCode: token.name,
      hyperCoreAddress: token.tokenId,
      hyperEvmAddress: token.evmContract.address
    })
  }
  return { links, skippedCount }
}

export const fetchSpotMeta = async (timeoutMs: number): Promise<unknown> =>
  await withTimeout('hyperliquid', timeoutMs, async signal => {
    const response = await fetch(`${config.providers.hyperliquid.uri}/info`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'spotMeta' }),
      signal
    })
    if (!response.ok) {
      const message = await response.text()
      throw new Error(
        `hyperliquid failed to fetch: ${response.status} ${message.slice(
          0,
          200
        )}`
      )
    }
    return await response.json()
  })

/**
 * CoinGecko lists some HyperCore tokens only by their linked HyperEVM contract.
 * Price those like the contract. The mappings are the ones in effect, with the
 * stored entries applied.
 */
export const linkHyperCoreTokens = (
  links: HyperCoreLink[],
  tokenTypes: TokenTypeMap,
  uidMapping: TokenMap,
  crossChainMapping: CrossChainMapping
): CrossChainMapping => {
  const out: CrossChainMapping = {}
  for (const { currencyCode, hyperCoreAddress, hyperEvmAddress } of links) {
    const coreKey = toCryptoKey({
      pluginId: 'hypercore',
      tokenId: createTokenId(
        tokenTypes.hypercore,
        currencyCode,
        hyperCoreAddress
      )
    })
    // A listing of its own is better:
    if (uidMapping[coreKey] != null || crossChainMapping[coreKey] != null) {
      continue
    }

    const hyperEvmTokenId = createTokenId(
      tokenTypes.hyperevm,
      currencyCode,
      hyperEvmAddress
    )
    const evmKey = toCryptoKey({
      pluginId: 'hyperevm',
      tokenId: hyperEvmTokenId
    })
    // The router follows one mapping, so point at the final asset:
    const evmMapping = crossChainMapping[evmKey]
    if (evmMapping != null) {
      out[coreKey] = { ...evmMapping, sourceChain: 'hypercore', currencyCode }
    } else if (uidMapping[evmKey] != null) {
      out[coreKey] = {
        sourceChain: 'hypercore',
        destChain: 'hyperevm',
        currencyCode,
        tokenId: hyperEvmTokenId
      }
    }
  }
  return out
}

/** Fetches the links, and reports if some of them could not be read. */
export const sweepHyperCoreLinks = async (opts: {
  crossChainMapping: CrossChainMapping
  stored: { platforms: StringNullMap; tokenTypes: TokenTypeMap }
  timeoutMs: number
  uidMapping: TokenMap
}): Promise<{ isComplete: boolean; mapping: CrossChainMapping }> => {
  const { crossChainMapping, stored, timeoutMs, uidMapping } = opts
  const platforms = { ...coingeckoPlatformIdMapping, ...stored.platforms }
  const tokenTypes = { ...defaultTokenTypes, ...stored.tokenTypes }

  // A stored null turns a chain off:
  if (
    platforms.hypercore == null ||
    tokenTypes.hypercore == null ||
    tokenTypes.hyperevm == null
  ) {
    return { isComplete: true, mapping: {} }
  }

  try {
    const { links, skippedCount } = parseHyperCoreLinks(
      await fetchSpotMeta(timeoutMs)
    )
    if (skippedCount > 0) {
      console.error(`hypercore link step skipped ${skippedCount} tokens`)
    }
    return {
      isComplete: skippedCount === 0,
      mapping: linkHyperCoreTokens(
        links,
        tokenTypes,
        uidMapping,
        crossChainMapping
      )
    }
  } catch (error: unknown) {
    console.error('hypercore link error', error)
    return { isComplete: false, mapping: {} }
  }
}
