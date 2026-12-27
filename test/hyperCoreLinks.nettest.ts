/**
 * Live contract test for the Hyperliquid reply that links HyperCore tokens to
 * their HyperEVM contracts. It only reads public metadata.
 *
 * Services: Hyperliquid (`api.hyperliquid.xyz/info`, `spotMeta`)
 * Env vars: none
 */
import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  fetchSpotMeta,
  linkHyperCoreTokens,
  parseHyperCoreLinks
} from '../src/v3/providers/coingecko/hyperCoreLinks'
import {
  defaultCrossChainMapping,
  defaultTokenTypes
} from '../src/v3/providers/edgerates/defaults'

describe('Hyperliquid spotMeta', function () {
  this.timeout(30000)

  it('should link the staked HYPE tokens to their contracts', async () => {
    const raw = await fetchSpotMeta(20000)
    const { links, skippedCount } = parseHyperCoreLinks(raw)
    assert.strictEqual(skippedCount, 0)
    assert.isAbove(links.length, 100)

    // The bundled entries must match the contracts in the live reply:
    for (const coreKey of [
      'hypercore_244d19a8576a492f44ee19622f4104e4',
      'hypercore_bc8a22f25703a03101630ce6b09f4baa'
    ]) {
      const bundled = defaultCrossChainMapping[coreKey]
      const evmKey = `hyperevm_${String(bundled.tokenId)}`
      const linked = linkHyperCoreTokens(
        links,
        defaultTokenTypes,
        { [evmKey]: { id: 'test', displayName: 'Test' } },
        {}
      )
      assert.strictEqual(linked[coreKey].tokenId, bundled.tokenId)
    }
  })
})
