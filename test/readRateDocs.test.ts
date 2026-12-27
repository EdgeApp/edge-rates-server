import { assert } from 'chai'
import * as edgeServerTools from 'edge-server-tools'
import { afterEach, beforeEach, describe, it } from 'mocha'

import { config } from '../src/config'
import { readRateDocs } from '../src/v3/providers/couch'

// `readRateDocs` reads `bulkGet` through the module's exports at call time,
// so replacing the export stubs it:
type BulkGet = typeof edgeServerTools.bulkGet
const mutableTools = edgeServerTools as { bulkGet: BulkGet }
const realBulkGet = mutableTools.bulkGet

const goodDoc = {
  crypto: { bitcoin: { USD: 50000 } },
  fiat: { EUR: { USD: 1.1 } }
}

describe('readRateDocs', () => {
  let calls: Array<{ couchUri: string; db: string; docs: unknown }> = []

  beforeEach(() => {
    calls = []
    const stub = async (
      couchUri: string,
      db: string,
      docs: unknown
    ): Promise<unknown> => {
      calls.push({ couchUri, db, docs })
      return {
        results: [
          {
            id: 'good',
            docs: [{ ok: { _id: 'good', _rev: '1-a', ...goodDoc } }]
          },
          {
            id: 'missing',
            docs: [
              {
                error: {
                  id: 'missing',
                  rev: 'undefined',
                  error: 'not_found',
                  reason: 'missing'
                }
              }
            ]
          },
          {
            id: 'deleted',
            docs: [{ ok: { _id: 'deleted', _rev: '2-b', _deleted: true } }]
          },
          {
            id: 'oneBadValue',
            docs: [
              {
                ok: {
                  _id: 'oneBadValue',
                  _rev: '1-c',
                  crypto: {
                    bitcoin: { USD: 'lots' },
                    ethereum: { USD: 3000 },
                    litecoin: { USD: 0 },
                    dogecoin: { USD: -1 }
                  },
                  fiat: {
                    EUR: null,
                    GBP: { USD: 1.5 },
                    JPY: { USD: NaN },
                    MXN: { USD: Infinity }
                  }
                }
              }
            ]
          },
          {
            id: 'cryptoOnly',
            docs: [
              {
                ok: {
                  _id: 'cryptoOnly',
                  _rev: '1-d',
                  crypto: { bitcoin: { USD: 42000 } }
                }
              }
            ]
          },
          {
            id: 'badSection',
            docs: [
              {
                ok: {
                  _id: 'badSection',
                  _rev: '1-e',
                  crypto: 'none',
                  fiat: { EUR: { USD: 1.1 } }
                }
              }
            ]
          }
        ]
      }
    }
    mutableTools.bulkGet = stub as unknown as BulkGet
  })

  afterEach(() => {
    mutableTools.bulkGet = realBulkGet
  })

  it('reads rates_data by id, each section and value on its own, keeping only positive numbers', async () => {
    const ids = [
      'good',
      'missing',
      'deleted',
      'oneBadValue',
      'cryptoOnly',
      'badSection'
    ]
    const warnings: string[] = []
    const realWarn = console.warn
    console.warn = (message: string) => {
      warnings.push(message)
    }
    let docs
    try {
      docs = await readRateDocs(ids)
    } finally {
      console.warn = realWarn
    }

    assert.deepEqual(calls, [
      {
        couchUri: config.couchUri,
        db: 'rates_data',
        docs: ids.map(id => ({ id }))
      }
    ])
    assert.deepEqual(Object.fromEntries(docs), {
      good: goodDoc,
      oneBadValue: {
        crypto: { ethereum: { USD: 3000 } },
        fiat: { GBP: { USD: 1.5 } }
      },
      cryptoOnly: { crypto: { bitcoin: { USD: 42000 } }, fiat: {} },
      badSection: { crypto: {}, fiat: { EUR: { USD: 1.1 } } }
    })
    assert.deepEqual(warnings, [
      'fixed rates: rates_data oneBadValue crypto.bitcoin.USD is not a positive number',
      'fixed rates: rates_data oneBadValue crypto.litecoin.USD is not a positive number',
      'fixed rates: rates_data oneBadValue crypto.dogecoin.USD is not a positive number',
      'fixed rates: rates_data oneBadValue fiat.EUR.USD is not a positive number',
      'fixed rates: rates_data oneBadValue fiat.JPY.USD is not a positive number',
      'fixed rates: rates_data oneBadValue fiat.MXN.USD is not a positive number',
      'fixed rates: rates_data badSection crypto is not an object'
    ])
  })
})
