import { assert } from 'chai'
import { describe, it } from 'mocha'

import { defaultTokenTypes } from '../src/v3/providers/edgerates/defaults'
import { asTokenTypeMap } from '../src/v3/types'
import { createTokenId } from '../src/v3/utils'

// Edge's tokenId for USDT on TON: the jetton master address in bounceable,
// url-safe, mainnet friendly form.
const usdtTokenId = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs'

// Other forms of the USDT master address, as `@ton/core` prints them:
const usdtForms = {
  raw: '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe',
  'non-bounceable': 'UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p',
  'standard base64': 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id/sDs',
  testnet: 'kQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_ntm',
  'testnet non-bounceable': '0QCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_iaj'
}

describe('createTokenId', () => {
  describe('ton', () => {
    it('should keep the bounceable url-safe mainnet form', () => {
      assert.strictEqual(createTokenId('ton', 'USDT', usdtTokenId), usdtTokenId)
    })

    for (const [name, address] of Object.entries(usdtForms)) {
      it(`should convert the ${name} form`, () => {
        assert.strictEqual(createTokenId('ton', 'USDT', address), usdtTokenId)
      })
    }

    it('should convert the raw form with upper-case hex', () => {
      assert.strictEqual(
        createTokenId('ton', 'USDT', usdtForms.raw.toUpperCase()),
        usdtTokenId
      )
    })

    it('should keep a masterchain workchain', () => {
      const masterchainTokenId =
        'Ef-rq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urqzps'
      const rawForm =
        '-1:abababababababababababababababababababababababababababababababab'
      const nonBounceableStandardForm =
        'Uf+rq6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq2ep'

      assert.strictEqual(createTokenId('ton', 'X', rawForm), masterchainTokenId)
      assert.strictEqual(
        createTokenId('ton', 'X', nonBounceableStandardForm),
        masterchainTokenId
      )
    })

    it('should return null without a contract address', () => {
      assert.isNull(createTokenId('ton', 'TON'))
    })

    it('should reject a bad checksum', () => {
      // The last character only changes the checksum's low byte:
      assert.throws(
        () =>
          createTokenId(
            'ton',
            'USDT',
            'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDt'
          ),
        'Invalid TON address checksum'
      )
    })

    it('should reject a wrong length', () => {
      assert.throws(
        () => createTokenId('ton', 'USDT', usdtTokenId.slice(0, -1)),
        /^Invalid TON address$/
      )
      assert.throws(
        () => createTokenId('ton', 'USDT', usdtForms.raw.slice(0, -1)),
        /^Invalid TON address$/
      )
    })

    it('should reject an unknown tag', () => {
      // Tag 0x12 with a valid checksum, built with `@ton/core`'s crc16:
      assert.throws(
        () =>
          createTokenId(
            'ton',
            'USDT',
            'EgCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_nSi'
          ),
        'Invalid TON address tag'
      )
    })

    it('should reject an out-of-range workchain', () => {
      // A workchain is a signed byte, so 128 and -129 are one past each end:
      assert.throws(
        () =>
          createTokenId('ton', 'USDT', usdtForms.raw.replace(/^0:/, '128:')),
        'Invalid TON address workchain'
      )
      assert.throws(
        () =>
          createTokenId('ton', 'USDT', usdtForms.raw.replace(/^0:/, '-129:')),
        'Invalid TON address workchain'
      )
    })
  })
})

describe('asTokenTypeMap', () => {
  it('should accept every default token type, ton included', () => {
    // The CoinGecko mapping run cleans the tokenTypes document with this, and
    // fails whole on a type it does not know:
    assert.strictEqual(asTokenTypeMap(defaultTokenTypes).ton, 'ton')
  })
})
