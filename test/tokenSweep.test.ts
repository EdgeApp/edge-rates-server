import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  asCoingeckoAssetResponse,
  buildCoingeckoMappings,
  mergeCrossChainMappings
} from '../src/v3/providers/coingecko/coingecko'
import {
  asCoinMarketCapAssetResponse,
  buildCoinmarketcapMapping
} from '../src/v3/providers/coinmarketcap/coinmarketcap'
import type { CrossChainMapping, TokenTypeMap } from '../src/v3/types'
import {
  combineCrossChainMappings,
  invertPlatformMapping
} from '../src/v3/utils'

// Settings documents from before HyperCore existed:
const oldTokenTypes: TokenTypeMap = { ethereum: 'evm' }
const oldSettings = {
  platformPriority: { ethereum: 1 },
  platforms: { ethereum: 'ethereum' },
  tokenTypes: oldTokenTypes
}

const usdc = {
  id: 'usd-coin',
  symbol: 'usdc',
  name: 'USDC',
  platforms: {
    hyperliquid: '0x6d1e7cde53ba9467b783cb7c530ce054',
    ethereum: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
  }
}
const ethereumKey = 'ethereum_a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const hypercoreKey = 'hypercore_6d1e7cde53ba9467b783cb7c530ce054'

describe('CoinGecko token sweep', () => {
  it('should map a chain that the stored settings lack', () => {
    const out = buildCoingeckoMappings(
      asCoingeckoAssetResponse([usdc]),
      oldSettings
    )
    assert.deepEqual(out.uidMapping, {
      [ethereumKey]: { id: 'usd-coin', displayName: 'USDC' }
    })
    assert.deepEqual(out.crossChainMapping, {
      [hypercoreKey]: {
        sourceChain: 'hypercore',
        destChain: 'ethereum',
        currencyCode: 'usdc',
        tokenId: 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
      }
    })
  })

  it('should let the stored settings win', () => {
    const assets = asCoingeckoAssetResponse([usdc])

    const turnedOff = buildCoingeckoMappings(assets, {
      ...oldSettings,
      platforms: { ...oldSettings.platforms, hypercore: null }
    })
    assert.isUndefined(turnedOff.crossChainMapping[hypercoreKey])

    const noTokens = buildCoingeckoMappings(assets, {
      ...oldSettings,
      tokenTypes: { ...oldTokenTypes, hypercore: null }
    })
    assert.isUndefined(noTokens.crossChainMapping[hypercoreKey])

    const reordered = buildCoingeckoMappings(assets, {
      ...oldSettings,
      platformPriority: { ethereum: 2, hypercore: 1 }
    })
    assert.property(reordered.uidMapping, hypercoreKey)
    assert.property(reordered.crossChainMapping, ethereumKey)
  })

  it('should skip only the broken parts of the list', () => {
    const out = buildCoingeckoMappings(
      asCoingeckoAssetResponse([
        { id: 'broken' },
        null,
        {
          id: 'reshaped',
          symbol: 'new',
          name: 'New',
          platforms: { ethereum: { address: '0x01' }, unknown: 5 }
        },
        { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', platforms: {} },
        {
          ...usdc,
          platforms: { ...usdc.platforms, base: null, 'arbitrum-one': '' }
        }
      ]),
      oldSettings
    )
    assert.strictEqual(out.skippedCount, 3)
    assert.strictEqual(out.tokenCount, 4)
    assert.deepEqual([...out.skippedIds], ['broken', 'reshaped'])
    assert.deepEqual(Object.keys(out.uidMapping), [ethereumKey])
    assert.deepEqual(Object.keys(out.crossChainMapping), [hypercoreKey])
  })
})

describe('mergeCrossChainMappings', () => {
  const makeMapping = (destChain: string): CrossChainMapping[string] => ({
    sourceChain: 'base',
    destChain,
    currencyCode: 'TEST',
    tokenId: 'token'
  })

  it('should keep only the entries that the sweep missed', () => {
    const out = mergeCrossChainMappings({
      isMissed: mapping => mapping.destChain === 'ethereum',
      previous: {
        base_missed: makeMapping('ethereum'),
        base_delisted: makeMapping('polygon'),
        base_seen: makeMapping('ethereum'),
        base_canonical: makeMapping('ethereum')
      },
      swept: { base_seen: makeMapping('solana') },
      uidMapping: { base_canonical: { id: 'coin', displayName: 'Coin' } }
    })
    assert.deepEqual(out, {
      base_missed: makeMapping('ethereum'),
      base_seen: makeMapping('solana')
    })
  })
})

describe('combineCrossChainMappings', () => {
  const key = 'hypercore_bc8a22f25703a03101630ce6b09f4baa'
  const makeMapping = (destChain: string): CrossChainMapping[string] => ({
    sourceChain: 'hypercore',
    destChain,
    currencyCode: 'KHYPE',
    tokenId: 'bc8a22f25703a03101630ce6b09f4baa'
  })

  it('should let a bundled entry win over the sweep', () => {
    const out = combineCrossChainMappings({ [key]: makeMapping('solana') }, {})
    assert.strictEqual(out[key].destChain, 'hyperevm')
  })

  it('should let a stored entry turn a bundled one off', () => {
    const itself = makeMapping('hypercore')
    const out = combineCrossChainMappings({}, { [key]: itself })
    assert.deepEqual(out[key], itself)
  })

  it('should follow a bundled destination that is itself mapped', () => {
    const evmKey = 'hyperevm_fd739d4e423301ce9385c1fb8850539d657c296d'
    const mapped = {
      [evmKey]: { ...makeMapping('ethereum'), tokenId: 'final' }
    }
    const bundledCopy = combineCrossChainMappings({}, {})[key]
    assert.strictEqual(bundledCopy.destChain, 'hyperevm')

    for (const out of [
      combineCrossChainMappings({}, mapped),
      combineCrossChainMappings(mapped, {}),
      // A new settings database starts with a copy of the bundled entries:
      combineCrossChainMappings({}, { ...mapped, [key]: bundledCopy })
    ]) {
      assert.deepInclude(out[key], {
        sourceChain: 'hypercore',
        destChain: 'ethereum',
        tokenId: 'final'
      })
    }

    // An explicit HyperCore entry still wins:
    const solana = makeMapping('solana')
    const out = combineCrossChainMappings({}, { ...mapped, [key]: solana })
    assert.deepEqual(out[key], solana)
  })
})

describe('invertPlatformMapping', () => {
  it('should let a stored chain take the platform of a bundled one', () => {
    const out = invertPlatformMapping(
      { first: 'one', second: 'shared' },
      { first: 'shared' }
    )
    assert.deepEqual([...out], [['shared', 'first']])
  })
})

describe('CoinMarketCap token sweep', () => {
  const makeCoin = (platformId: number, address: string | null): unknown => ({
    id: 825,
    name: 'Tether USDt',
    symbol: 'USDT',
    platform: { id: platformId, token_address: address }
  })

  it('should merge the settings and skip a malformed coin', () => {
    const { data } = asCoinMarketCapAssetResponse({
      data: [
        makeCoin(1, '0xdAC17F958D2ee523a2206206994597C13D831ec7'),
        makeCoin(1, null)
      ]
    })
    const key = 'ethereum_dac17f958d2ee523a2206206994597c13d831ec7'

    // An empty document uses the bundled map:
    const bundled = buildCoinmarketcapMapping(data, {
      platforms: {},
      tokenTypes: {}
    })
    assert.strictEqual(bundled.skippedCount, 1)
    assert.deepEqual(bundled.mapping, {
      [key]: { id: '825', displayName: 'Tether USDt' }
    })

    // A stored null turns the chain off:
    const turnedOff = buildCoinmarketcapMapping(data, {
      platforms: { ethereum: null },
      tokenTypes: {}
    })
    assert.deepEqual(turnedOff.mapping, {})

    const noTokens = buildCoinmarketcapMapping(data, {
      platforms: {},
      tokenTypes: { ethereum: null }
    })
    assert.deepEqual(noTokens.mapping, {})
  })
})
