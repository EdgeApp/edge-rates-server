import { assert } from 'chai'
import { describe, it } from 'mocha'

import { fixIncomingGetRatesParams } from '../src/v3/router'
import type { EdgeAsset, IncomingGetRatesParams } from '../src/v3/types'
import { fromCryptoKey, toCryptoKey } from '../src/v3/utils'

const keyFixtures: Array<{ asset: EdgeAsset; key: string }> = [
  {
    asset: { pluginId: 'bitcoin', tokenId: null },
    key: 'bitcoin'
  },
  {
    asset: {
      pluginId: 'ethereum',
      tokenId: 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
    },
    key: 'ethereum_a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
  },
  // TON jetton tokenIds are url-safe base64, so they may hold `_` anywhere:
  {
    asset: {
      pluginId: 'ton',
      tokenId: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'
    },
    key: 'ton_EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'
  },
  {
    asset: {
      pluginId: 'ton',
      tokenId: 'EQCvxJy4eG8hyHBFsZ7eePxrRsUQSFE_jpptRAYBmcG_DOGS'
    },
    key: 'ton_EQCvxJy4eG8hyHBFsZ7eePxrRsUQSFE_jpptRAYBmcG_DOGS'
  },
  {
    asset: {
      pluginId: 'ton',
      tokenId: 'EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT'
    },
    key: 'ton_EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT'
  },
  {
    asset: {
      pluginId: 'ripple',
      tokenId:
        '524C555344000000000000000000000000000000-rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De'
    },
    key: 'ripple_524C555344000000000000000000000000000000-rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De'
  },
  // A Sui coin type keeps the `_` in its module and type names once the
  // colon-delimited token type strips its colons:
  {
    asset: {
      pluginId: 'sui',
      tokenId:
        '0x83556891f4a0f233ce7b05cfe7f957d4020492a34f5405b2cb9377d060bef4bfspring_suiSPRING_SUI'
    },
    key: 'sui_0x83556891f4a0f233ce7b05cfe7f957d4020492a34f5405b2cb9377d060bef4bfspring_suiSPRING_SUI'
  }
]

describe('crypto keys', () => {
  for (const { asset, key } of keyFixtures) {
    it(`should round trip ${key}`, () => {
      assert.strictEqual(toCryptoKey(asset), key)
      assert.deepStrictEqual(fromCryptoKey(key), asset)
    })
  }
})

// A pluginId holding `_` would build the same key as this USDC token:
const ambiguousAsset: EdgeAsset = {
  pluginId: 'ethereum_a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  tokenId: null
}

const makeParams = (assets: EdgeAsset[]): IncomingGetRatesParams => ({
  targetFiat: 'USD',
  crypto: assets.map(asset => ({ isoDate: undefined, asset, rate: undefined })),
  fiat: []
})

describe('fixIncomingGetRatesParams', () => {
  const rightNow = new Date('2026-12-05T12:34:56.789Z')

  it('should accept a tokenId that contains _', () => {
    const assets: EdgeAsset[] = [
      { pluginId: 'bitcoin', tokenId: null },
      {
        pluginId: 'ton',
        tokenId: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'
      }
    ]

    const params = fixIncomingGetRatesParams(makeParams(assets), rightNow)

    assert.deepStrictEqual(
      params.crypto.map(crypto => toCryptoKey(crypto.asset)),
      ['bitcoin', 'ton_EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs']
    )
    assert.strictEqual(
      params.crypto[1].isoDate.toISOString(),
      '2026-12-05T12:34:00.000Z'
    )
  })

  it('should reject a pluginId that contains _', () => {
    assert.throws(
      () => fixIncomingGetRatesParams(makeParams([ambiguousAsset]), rightNow),
      'pluginId cannot include _'
    )
  })

  // `ratesV3` answers 400 to anything this throws, so one such pluginId fails
  // the whole request:
  it('should reject a whole request when one pluginId contains _', () => {
    const assets: EdgeAsset[] = [
      { pluginId: 'bitcoin', tokenId: null },
      ambiguousAsset
    ]

    assert.throws(
      () => fixIncomingGetRatesParams(makeParams(assets), rightNow),
      'pluginId cannot include _'
    )
  })
})
