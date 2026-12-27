import { assert } from 'chai'
import { describe, it } from 'mocha'

import { asCoingeckoAssetResponse } from '../src/v3/providers/coingecko/coingecko'

describe('coingecko asset list', () => {
  it('should skip a malformed coin and keep the rest', () => {
    const good = {
      id: 'hyperliquid',
      symbol: 'hype',
      name: 'Hyperliquid',
      platforms: { hyperliquid: '0x0d01dc56dcaaca66ad901c959b4011ec' }
    }
    const bad = { id: 'broken', symbol: null, name: 'Broken', platforms: {} }
    assert.deepEqual(asCoingeckoAssetResponse([bad, good]), [
      { id: 'broken' },
      good
    ])
  })
})
