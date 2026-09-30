import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  coingeckoMainnetCurrencyMapping,
  coingeckoPlatformIdMapping
} from '../src/v3/providers/coingecko/defaultPluginIdMapping'
import {
  coinmarketcapMainnetCurrencyMapping,
  coinmarketcapPlatformIdMapping
} from '../src/v3/providers/coinmarketcap/defaultPluginIdMapping'
import {
  defaultCrossChainMapping,
  defaultPlatformPriority,
  defaultTokenTypes
} from '../src/v3/providers/edgerates/defaults'
import { createTokenId } from '../src/v3/utils'

describe('hypercore', () => {
  it('should price native HYPE the same on both Hyperliquid chains', () => {
    for (const mapping of [
      coingeckoMainnetCurrencyMapping,
      coinmarketcapMainnetCurrencyMapping
    ]) {
      assert.isString(mapping.hypercore)
      assert.strictEqual(mapping.hypercore, mapping.hyperevm)
    }
  })

  it('should give each CoinGecko platform to one plugin', () => {
    // The token sweep inverts this map. A shared platform would drop a chain:
    const platforms = Object.values(coingeckoPlatformIdMapping).filter(
      platform => platform != null
    )
    assert.strictEqual(new Set(platforms).size, platforms.length)
  })

  it('should not look up HyperCore tokens on CoinMarketCap', () => {
    assert.isNull(coinmarketcapPlatformIdMapping.hypercore)
  })

  it('should turn a CoinGecko address into the Edge tokenId', () => {
    assert.strictEqual(
      createTokenId(
        defaultTokenTypes.hypercore,
        'USDC',
        '0x6D1E7CDE53BA9467B783CB7C530CE054'
      ),
      '6d1e7cde53ba9467b783cb7c530ce054'
    )
  })

  it('should rank after the chains its assets are bridged from', () => {
    const { bitcoin, ethereum, hypercore, hyperevm, solana } =
      defaultPlatformPriority
    assert.isAbove(hypercore, Math.max(bitcoin, ethereum, hyperevm, solana))
  })

  it('should price the staked HYPE tokens from HyperEVM', () => {
    // The HyperEVM contracts Hyperliquid's `spotMeta` links these tokens to:
    assert.deepEqual(
      defaultCrossChainMapping.hypercore_244d19a8576a492f44ee19622f4104e4,
      {
        sourceChain: 'hypercore',
        destChain: 'hyperevm',
        currencyCode: 'STHYPE',
        tokenId: '94e8396e0869c9f2200760af0621afd240e1cf38'
      }
    )
    assert.deepEqual(
      defaultCrossChainMapping.hypercore_bc8a22f25703a03101630ce6b09f4baa,
      {
        sourceChain: 'hypercore',
        destChain: 'hyperevm',
        currencyCode: 'KHYPE',
        tokenId: 'fd739d4e423301ce9385c1fb8850539d657c296d'
      }
    )
  })
})
