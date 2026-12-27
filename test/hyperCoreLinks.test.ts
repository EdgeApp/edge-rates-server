import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  linkHyperCoreTokens,
  parseHyperCoreLinks
} from '../src/v3/providers/coingecko/hyperCoreLinks'
import { defaultTokenTypes } from '../src/v3/providers/edgerates/defaults'
import type { CrossChainMapping, TokenMap } from '../src/v3/types'

describe('HyperCore links', () => {
  // Rows from the live `spotMeta` reply, cut to the fields we read:
  const { links, skippedCount } = parseHyperCoreLinks({
    tokens: [
      {
        name: 'KHYPE',
        tokenId: '0xbc8a22f25703a03101630ce6b09f4baa',
        evmContract: { address: '0xfd739D4e423301CE9385c1fb8850539D657C296D' }
      },
      {
        name: 'HYPE',
        tokenId: '0x0d01dc56dcaaca66ad901c959b4011ec',
        evmContract: null
      }
    ]
  })
  const coreKey = 'hypercore_bc8a22f25703a03101630ce6b09f4baa'
  const evmKey = 'hyperevm_fd739d4e423301ce9385c1fb8850539d657c296d'
  const link = (
    uidMapping: TokenMap,
    crossChainMapping: CrossChainMapping
  ): CrossChainMapping =>
    linkHyperCoreTokens(links, defaultTokenTypes, uidMapping, crossChainMapping)
  const listed = { id: 'kinetic-staked-hype', displayName: 'Kinetiq' }

  it('should price a token like its HyperEVM contract', () => {
    const out = link({ [evmKey]: listed }, {})
    assert.deepEqual(out, {
      [coreKey]: {
        sourceChain: 'hypercore',
        destChain: 'hyperevm',
        currencyCode: 'KHYPE',
        tokenId: 'fd739d4e423301ce9385c1fb8850539d657c296d'
      }
    })
  })

  it('should follow a contract that is itself mapped', () => {
    const out = link(
      {},
      {
        [evmKey]: {
          sourceChain: 'hyperevm',
          destChain: 'ethereum',
          currencyCode: 'khype',
          tokenId: 'token'
        }
      }
    )
    assert.deepEqual(out[coreKey], {
      sourceChain: 'hypercore',
      destChain: 'ethereum',
      currencyCode: 'KHYPE',
      tokenId: 'token'
    })
  })

  it('should leave listed and unpriced tokens alone', () => {
    assert.deepEqual(link({}, {}), {})
    assert.deepEqual(link({ [coreKey]: listed, [evmKey]: listed }, {}), {})

    const mapped = {
      sourceChain: 'hypercore',
      destChain: 'ethereum',
      currencyCode: 'khype',
      tokenId: 'token'
    }
    assert.deepEqual(link({ [evmKey]: listed }, { [coreKey]: mapped }), {})
  })

  it('should count the rows it cannot read', () => {
    // A token without a contract is normal:
    assert.strictEqual(skippedCount, 0)

    const reshaped = parseHyperCoreLinks({
      tokens: [
        { name: 'A', tokenId: '0x01', evmContract: { contract: '0x02' } },
        { name: 'B', tokenId: '0x03', contract: { address: '0x04' } },
        null
      ]
    })
    assert.deepEqual(reshaped, { links: [], skippedCount: 3 })
  })

  it('should reject a reply without tokens', () => {
    assert.throws(() => parseHyperCoreLinks({ tokens: [] }), 'no tokens')
    assert.throws(() => parseHyperCoreLinks({ universe: [] }))
  })
})
