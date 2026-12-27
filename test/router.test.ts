import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  applyCrossChainMappings,
  routerSyncedDocuments
} from '../src/v3/router'

describe('applyCrossChainMappings', () => {
  const [storedDoc, automatedDoc] = routerSyncedDocuments
  const getKhypeChain = (): string => {
    const { mappedParams } = applyCrossChainMappings({
      targetFiat: 'USD',
      crypto: [
        {
          isoDate: new Date('2026-01-01'),
          asset: {
            pluginId: 'hypercore',
            tokenId: 'bc8a22f25703a03101630ce6b09f4baa'
          },
          rate: undefined
        }
      ],
      fiat: []
    })
    return mappedParams.crypto[0].asset.pluginId
  }

  it('should use the bundled entries that the stored documents lack', async () => {
    assert.strictEqual(getKhypeChain(), 'hyperevm')

    const revs: Record<string, number> = {}
    const db: any = {
      get: async (id: string) => ({
        _id: id,
        _rev: String((revs[id] = (revs[id] ?? 0) + 1))
      }),
      insert: async () => ({ ok: true, rev: '9' })
    }
    await automatedDoc.sync(db)
    assert.strictEqual(getKhypeChain(), 'hyperevm')
    await storedDoc.sync(db)
    assert.strictEqual(getKhypeChain(), 'hyperevm')
  })
})
