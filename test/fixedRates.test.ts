import { assert } from 'chai'
import { describe, it } from 'mocha'
import { join, sep } from 'path'

import { asConfig, asFixedRates } from '../src/config'
import type * as FixedRatesModule from '../src/v3/fixedRates'
import type { GetRatesParams, RateDocument } from '../src/v3/types'

// Load the fixed-rates module with Redis, getRates and every provider module
// replaced by modules that throw on any use, so an answer that reached any of
// them fails the test. Every other `src` module loads afresh with it, since a
// copy another test file cached is bound to the real ones. The real modules
// go back into the cache right after:
const throwingModules = [
  '../src/v3/getRates',
  '../src/v3/providers/redis',
  '../src/v3/providers/allProviders',
  '../src/v3/providers/couch',
  '../src/utils/dbUtils'
]
const sourcePath = join(__dirname, '../src') + sep
const loadIsolated = (): typeof FixedRatesModule => {
  const fixedRatesPath = require.resolve('../src/v3/fixedRates')
  const takeSourceModules = (): Array<[string, NodeModule | undefined]> => {
    const taken = Object.entries(require.cache).filter(([path]) =>
      path.startsWith(sourcePath)
    )
    for (const [path] of taken) require.cache[path] = undefined
    return taken
  }
  const saved = takeSourceModules()
  for (const name of throwingModules) {
    const path = require.resolve(name)
    const exports = new Proxy(
      {},
      {
        get: (_target, prop) => {
          throw new Error(`fixed rates used ${name} (${String(prop)})`)
        }
      }
    )
    require.cache[path] = {
      id: path,
      filename: path,
      loaded: true,
      exports
    } as unknown as NodeModule
  }
  try {
    return require(fixedRatesPath)
  } finally {
    // The isolated modules leave the cache too, so other test files load the
    // real ones:
    takeSourceModules()
    for (const [path, module] of saved) require.cache[path] = module
  }
}
const { checkFixedRates, fixedRatesV3, perUsdOf, usdOf } = loadIsolated()

const fixed = asFixedRates({
  default: 10000,
  overrides: [
    { rate: 60000, pluginId: 'bitcoin' },
    { rate: 0.9, fiatCurrency: 'iso:EUR' }
  ]
})

const USDC = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const rightNow = new Date('2026-03-01T12:00:30.000Z')
const now = new Date('2026-03-01T12:00:00.000Z')

const btc = { pluginId: 'bitcoin', tokenId: null }
const eth = { pluginId: 'ethereum', tokenId: null }
const usdc = { pluginId: 'ethereum', tokenId: USDC }

interface FakeReader {
  ids: string[][]
  read: (ids: string[]) => Promise<Map<string, RateDocument>>
}
const makeReader = (docs: Record<string, RateDocument> = {}): FakeReader => {
  const ids: string[][] = []
  return {
    ids,
    read: async requested => {
      ids.push(requested)
      const out = new Map<string, RateDocument>()
      for (const id of requested) {
        if (docs[id] != null) out.set(id, docs[id])
      }
      return out
    }
  }
}

const request = (
  targetFiat: string,
  crypto: Array<{ asset: { pluginId: string; tokenId: string | null } }>,
  fiat: string[],
  isoDate: Date = now
): GetRatesParams => ({
  targetFiat,
  crypto: crypto.map(c => ({ ...c, isoDate, rate: undefined })),
  fiat: fiat.map(fiatCode => ({ fiatCode, isoDate, rate: undefined }))
})

describe('checkFixedRates', () => {
  // Each config goes through the cleaner first, as the server's does:
  const refuses = (raw: unknown, field: RegExp): void => {
    const clean = asFixedRates(raw)
    assert.throws(() => {
      checkFixedRates(clean)
    }, field)
  }

  it('accepts the example config', () => {
    checkFixedRates(fixed)
  })

  it('refuses a zero or negative default', () => {
    refuses({ default: 0, overrides: [] }, /fixedRates\.default/)
    refuses({ default: -1, overrides: [] }, /fixedRates\.default/)
  })

  it('refuses a NaN or infinite rate', () => {
    refuses(
      { default: 1, overrides: [{ rate: NaN, pluginId: 'bitcoin' }] },
      /fixedRates\.overrides\[0\]\.rate/
    )
    refuses(
      {
        default: 1,
        overrides: [
          { rate: 1, pluginId: 'bitcoin' },
          { rate: Infinity, fiatCurrency: 'iso:EUR' }
        ]
      },
      /fixedRates\.overrides\[1\]\.rate/
    )
    refuses({ default: Infinity, overrides: [] }, /fixedRates\.default/)
  })

  it('refuses an override with both pluginId and fiatCurrency, or neither', () => {
    refuses(
      {
        default: 1,
        overrides: [{ rate: 1, pluginId: 'bitcoin', fiatCurrency: 'iso:EUR' }]
      },
      /fixedRates\.overrides\[0\] names both pluginId and fiatCurrency/
    )
    refuses(
      { default: 1, overrides: [{ rate: 1 }] },
      /fixedRates\.overrides\[0\] names neither/
    )
  })

  it('refuses a fiatCurrency without iso:, and iso:USD', () => {
    refuses(
      { default: 1, overrides: [{ rate: 1, fiatCurrency: 'EUR' }] },
      /fixedRates\.overrides\[0\]\.fiatCurrency/
    )
    refuses(
      { default: 1, overrides: [{ rate: 1, fiatCurrency: 'iso:eur' }] },
      /fixedRates\.overrides\[0\]\.fiatCurrency/
    )
    refuses(
      { default: 1, overrides: [{ rate: 1, fiatCurrency: 'iso:USD' }] },
      /fixedRates\.overrides\[0\]\.fiatCurrency cannot be iso:USD/
    )
  })

  it('refuses an empty pluginId', () => {
    refuses(
      { default: 1, overrides: [{ rate: 1, pluginId: '' }] },
      /fixedRates\.overrides\[0\]\.pluginId cannot be empty/
    )
  })

  it('refuses a duplicate crypto override and a duplicate fiat override', () => {
    refuses(
      {
        default: 1,
        overrides: [
          { rate: 1, pluginId: 'ethereum', tokenId: USDC },
          { rate: 2, pluginId: 'ethereum', tokenId: USDC }
        ]
      },
      /fixedRates\.overrides\[1\]\.pluginId .* duplicate/
    )
    refuses(
      {
        default: 1,
        overrides: [
          { rate: 1, pluginId: 'bitcoin' },
          { rate: 2, pluginId: 'bitcoin', tokenId: null }
        ]
      },
      /fixedRates\.overrides\[1\]\.pluginId .* duplicate/
    )
    refuses(
      {
        default: 1,
        overrides: [
          { rate: 1, fiatCurrency: 'iso:EUR' },
          { rate: 2, fiatCurrency: 'iso:EUR' }
        ]
      },
      /fixedRates\.overrides\[1\]\.fiatCurrency .* duplicate/
    )
  })

  it('refuses tokenId on a fiat override, null included', () => {
    refuses(
      {
        default: 1,
        overrides: [{ rate: 1, fiatCurrency: 'iso:EUR', tokenId: null }]
      },
      /fixedRates\.overrides\[0\]\.tokenId belongs on a crypto override only/
    )
    refuses(
      {
        default: 1,
        overrides: [{ rate: 1, fiatCurrency: 'iso:EUR', tokenId: USDC }]
      },
      /fixedRates\.overrides\[0\]\.tokenId/
    )
  })

  it('accepts tokenId absent, null or a string', () => {
    checkFixedRates(
      asFixedRates({
        default: 1,
        overrides: [
          { rate: 1, pluginId: 'bitcoin' },
          { rate: 1, pluginId: 'ethereum', tokenId: null },
          { rate: 1, pluginId: 'ethereum', tokenId: USDC }
        ]
      })
    )
  })
})

describe('asFixedRates', () => {
  it('cleans the example config, defaulting overrides to none', () => {
    assert.deepEqual(asFixedRates({ default: 5 }), {
      default: 5,
      overrides: []
    })
    assert.deepEqual(
      asFixedRates({
        default: 10000,
        overrides: [
          { rate: 60000, pluginId: 'bitcoin', tokenId: null },
          { rate: 0.9, fiatCurrency: 'iso:EUR' }
        ]
      }).overrides.map(o => o.rate),
      [60000, 0.9]
    )
  })

  it('refuses an unknown key in an override, naming it and the override', () => {
    // A misspelled tokenId would otherwise make a token override a native one:
    assert.throws(
      () =>
        asFixedRates({
          default: 1,
          overrides: [
            { rate: 1, fiatCurrency: 'iso:EUR' },
            { rate: 1, pluginId: 'ethereum', tokenID: USDC }
          ]
        }),
      /Unknown key "tokenID" at \.overrides\[1\]/
    )
  })

  it('refuses an unknown top-level key, naming it', () => {
    // A misspelled overrides would otherwise drop every override:
    assert.throws(
      () =>
        asFixedRates({
          default: 1,
          override: [{ rate: 1, pluginId: 'bitcoin' }]
        }),
      /Unknown key "override"/
    )
  })

  it('names the fixedRates field through the server config', () => {
    assert.throws(
      () =>
        asConfig({
          fixedRates: { default: 1, overrides: [{ rate: 1, fiat: 'iso:EUR' }] }
        }),
      /Unknown key "fiat" at \.fixedRates\.overrides\[0\]/
    )
    assert.strictEqual(asConfig({}).fixedRates, undefined)
  })
})

describe('usdOf and perUsdOf', () => {
  const tokenFixed = asFixedRates({
    default: 10000,
    overrides: [{ rate: 1, pluginId: 'ethereum', tokenId: USDC }]
  })

  it('gives the default for any asset with no override', () => {
    assert.strictEqual(usdOf(fixed, eth), 10000)
    assert.strictEqual(
      usdOf(fixed, { pluginId: 'anything', tokenId: undefined }),
      10000
    )
    assert.strictEqual(usdOf(fixed, usdc), 10000)
  })

  it('gives a crypto override only for its exact asset', () => {
    assert.strictEqual(usdOf(fixed, btc), 60000)
    assert.strictEqual(
      usdOf(fixed, { pluginId: 'bitcoin', tokenId: undefined }),
      60000
    )
    assert.strictEqual(
      usdOf(fixed, { pluginId: 'bitcoin', tokenId: 'x' }),
      10000
    )
    assert.strictEqual(usdOf(tokenFixed, usdc), 1)
    // A token override leaves the chain's native asset alone:
    assert.strictEqual(usdOf(tokenFixed, eth), 10000)
  })

  it('gives 1 for any fiat with no override and for USD', () => {
    assert.strictEqual(perUsdOf(fixed, 'USD'), 1)
    assert.strictEqual(perUsdOf(fixed, 'MXN'), 1)
    assert.strictEqual(perUsdOf(tokenFixed, 'EUR'), 1)
  })

  it("gives a fiat override's rate for its own fiat only", () => {
    assert.strictEqual(perUsdOf(fixed, 'EUR'), 0.9)
    assert.strictEqual(perUsdOf(fixed, 'GBP'), 1)
  })
})

describe('fixedRatesV3', () => {
  const rates = (result: GetRatesParams): Array<number | undefined> => [
    ...result.crypto.map(c => c.rate),
    ...result.fiat.map(f => f.rate)
  ]

  it('answers current crypto in USD, EUR and MXN', async () => {
    const reader = makeReader()
    const usd = await fixedRatesV3(
      request('USD', [{ asset: btc }, { asset: eth }, { asset: usdc }], []),
      rightNow,
      fixed,
      reader.read
    )
    assert.deepEqual(rates(usd), [60000, 10000, 10000])
    assert.strictEqual(usd.targetFiat, 'USD')
    assert.deepEqual(usd.crypto[2].asset, usdc)
    assert.strictEqual(usd.crypto[2].isoDate.toISOString(), now.toISOString())

    const eur = await fixedRatesV3(
      request('EUR', [{ asset: btc }, { asset: eth }], []),
      rightNow,
      fixed,
      reader.read
    )
    assert.deepEqual(rates(eur), [54000, 9000])

    const mxn = await fixedRatesV3(
      request('MXN', [{ asset: btc }], []),
      rightNow,
      fixed,
      reader.read
    )
    assert.deepEqual(rates(mxn), [60000])

    // Current answers read no stored history:
    assert.deepEqual(reader.ids, [])
  })

  it('answers current fiat in USD and EUR', async () => {
    const reader = makeReader()
    const usd = await fixedRatesV3(
      request('USD', [], ['EUR', 'MXN']),
      rightNow,
      fixed,
      reader.read
    )
    assert.deepEqual(rates(usd), [1 / 0.9, 1])

    const eur = await fixedRatesV3(
      request('EUR', [], ['USD', 'MXN']),
      rightNow,
      fixed,
      reader.read
    )
    assert.deepEqual(rates(eur), [0.9, 0.9])
    assert.deepEqual(reader.ids, [])
  })

  it('reads stored history through the couch reader by default', async () => {
    // The isolated couch module throws on use, so reaching it fails here:
    let caught: unknown
    try {
      await fixedRatesV3(request('USD', [{ asset: btc }], []), rightNow, fixed)
    } catch (error: unknown) {
      caught = error
    }
    assert.match(String(caught), /providers\/couch \(readRateDocs\)/)
  })

  describe('historical', () => {
    const jan1 = new Date('2026-01-01T00:00:00.000Z')
    const jan2 = new Date('2026-01-02T00:00:00.000Z')
    const feb1 = new Date('2026-02-01T00:00:00.000Z')
    const docs: Record<string, RateDocument> = {
      [jan1.toISOString()]: {
        crypto: { bitcoin: { USD: 42000 } },
        fiat: { EUR: { USD: 1.25 }, GBP: { USD: 1.5 } }
      },
      [jan2.toISOString()]: {
        crypto: { bitcoin: { USD: 50000 } },
        fiat: {}
      }
    }

    it('replaces the config price with a stored crypto value', async () => {
      const result = await fixedRatesV3(
        request('USD', [{ asset: btc }, { asset: eth }], [], jan1),
        rightNow,
        fixed,
        makeReader(docs).read
      )
      // ETH is missing from the doc, so it keeps the config's price:
      assert.deepEqual(rates(result), [42000, 10000])
    })

    it('replaces the fiat override with a stored row for that date', async () => {
      const result = await fixedRatesV3(
        request('EUR', [{ asset: btc }, { asset: eth }], [], jan1),
        rightNow,
        fixed,
        makeReader(docs).read
      )
      // USD 1.25 per EUR is 0.8 EUR per USD:
      assert.deepEqual(rates(result), [33600, 8000])
    })

    it('uses the config fiat rate when the date has no row for it', async () => {
      const result = await fixedRatesV3(
        request('EUR', [{ asset: btc }, { asset: eth }], [], jan2),
        rightNow,
        fixed,
        makeReader(docs).read
      )
      // ETH has no stored value, so it keeps the config's price:
      assert.deepEqual(rates(result), [45000, 9000])
    })

    it('gives the config values when the date has no doc', async () => {
      const usd = await fixedRatesV3(
        request('USD', [{ asset: btc }], ['EUR'], feb1),
        rightNow,
        fixed,
        makeReader(docs).read
      )
      assert.deepEqual(rates(usd), [60000, 1 / 0.9])
      const eur = await fixedRatesV3(
        request('EUR', [{ asset: btc }], [], feb1),
        rightNow,
        fixed,
        makeReader(docs).read
      )
      assert.deepEqual(rates(eur), [54000])
    })

    it("answers fiat from the stored rows' ratio, each missing row from the config", async () => {
      const eur = await fixedRatesV3(
        request('EUR', [], ['GBP', 'MXN', 'USD', 'JPY'], jan1),
        rightNow,
        fixed,
        makeReader(docs).read
      )
      // EUR is 0.8 per USD and GBP 1 / 1.5 per USD on that date. MXN and JPY
      // (with no stored value) take the config's 1:
      const [gbp, mxn, usd, jpy] = rates(eur)
      assert.closeTo(gbp!, 1.2, 1e-12)
      assert.closeTo(mxn!, 0.8, 1e-12)
      assert.closeTo(usd!, 0.8, 1e-12)
      assert.closeTo(jpy!, 0.8, 1e-12)

      const usdTarget = await fixedRatesV3(
        request('USD', [], ['EUR', 'GBP'], jan2),
        rightNow,
        fixed,
        makeReader(docs).read
      )
      assert.deepEqual(rates(usdTarget), [1 / 0.9, 1])
    })

    it('reads the 5-minute crypto bucket and the midnight fiat bucket', async () => {
      const reader = makeReader()
      await fixedRatesV3(
        request('EUR', [{ asset: btc }], [], new Date('2026-01-05T10:07:42Z')),
        rightNow,
        fixed,
        reader.read
      )
      await fixedRatesV3(
        request('USD', [], ['EUR'], new Date('2026-01-06T13:45:00Z')),
        rightNow,
        fixed,
        reader.read
      )
      await fixedRatesV3(
        request('USD', [{ asset: eth }], [], new Date('2026-01-07T23:59:59Z')),
        rightNow,
        fixed,
        reader.read
      )
      assert.deepEqual(reader.ids, [
        ['2026-01-05T10:05:00.000Z', '2026-01-05T00:00:00.000Z'],
        ['2026-01-06T00:00:00.000Z'],
        ['2026-01-07T23:55:00.000Z']
      ])
    })

    it('answers from the config when the stored history cannot be read', async () => {
      const errors: unknown[] = []
      const realError = console.error
      console.error = (...args: unknown[]) => {
        errors.push(args[0])
      }
      try {
        const result = await fixedRatesV3(
          request('EUR', [{ asset: btc }, { asset: eth }], ['GBP'], jan1),
          rightNow,
          fixed,
          async () => {
            throw new Error('Database does not exist.')
          }
        )
        assert.deepEqual(rates(result), [54000, 9000, 0.9])
      } finally {
        console.error = realError
      }
      assert.deepEqual(errors, ['fixed rates: reading rates_data failed:'])
    })

    it('judges the fiat leg of a crypto entry by the fiat rule', async () => {
      // Ten minutes ago is historical for crypto but current for fiat, so
      // today's midnight row is not read and EUR keeps the config's 0.9:
      const tenMinutesAgo = new Date('2026-03-01T11:50:00.000Z')
      const reader = makeReader({
        [tenMinutesAgo.toISOString()]: {
          crypto: { bitcoin: { USD: 50000 } },
          fiat: {}
        },
        '2026-03-01T00:00:00.000Z': {
          crypto: {},
          fiat: { EUR: { USD: 1.25 } }
        }
      })
      const result = await fixedRatesV3(
        request('EUR', [{ asset: btc }], ['USD'], tenMinutesAgo),
        rightNow,
        fixed,
        reader.read
      )
      assert.deepEqual(rates(result), [45000, 0.9])
      assert.deepEqual(reader.ids, [[tenMinutesAgo.toISOString()]])
    })

    it('reads the 1-minute crypto bucket for a date under five minutes old', async () => {
      // Historical by the crypto rule (over a minute old) but under five
      // minutes, as the push daemons' floored requests usually are:
      const recent = new Date('2026-03-01T11:57:42.000Z')
      const reader = makeReader({
        '2026-03-01T11:57:00.000Z': {
          crypto: { bitcoin: { USD: 58000 } },
          fiat: {}
        },
        '2026-03-01T11:55:00.000Z': {
          crypto: { bitcoin: { USD: 1 } },
          fiat: {}
        }
      })
      const result = await fixedRatesV3(
        request('USD', [{ asset: btc }], [], recent),
        rightNow,
        fixed,
        reader.read
      )
      assert.deepEqual(rates(result), [58000])
      assert.deepEqual(reader.ids, [['2026-03-01T11:57:00.000Z']])
    })

    it('answers a future date from the config without reading', async () => {
      const reader = makeReader(docs)
      const result = await fixedRatesV3(
        request('EUR', [{ asset: btc }], ['MXN'], new Date('2027-01-01Z')),
        rightNow,
        fixed,
        reader.read
      )
      assert.deepEqual(rates(result), [54000, 0.9])
      assert.deepEqual(reader.ids, [])
    })
  })
})
