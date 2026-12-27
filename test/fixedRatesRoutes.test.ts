import { assert } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type { ExpressRequest } from 'serverlet/express'

import { asFixedRates, config } from '../src/config'
import * as getRatesModule from '../src/v3/getRates'
import { idleForFixedRates, main } from '../src/v3/indexEngines'
import { ratesV2, rateV2 } from '../src/v3/legacyRouter'
import { ratesV3, routerSyncedDocuments } from '../src/v3/router'
import type { GetRatesFunc } from '../src/v3/types'

const USDC = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const polygonUsdc = '2791bca1f2de4661ed88a30c99a7a9449aa84174'

const fixed = asFixedRates({
  default: 10000,
  overrides: [
    { rate: 60000, pluginId: 'bitcoin', tokenId: null },
    { rate: 1, pluginId: 'ethereum', tokenId: USDC },
    { rate: 0.9, fiatCurrency: 'iso:EUR' }
  ]
})

// The router reads `getRates` through the module's exports at call time,
// so replacing the export stubs it:
const originalFixedRates = config.fixedRates
const mutableGetRates = getRatesModule as { getRates: GetRatesFunc }
const realGetRates = mutableGetRates.getRates
let getRatesCalls = 0
const throwingGetRates: GetRatesFunc = async () => {
  ++getRatesCalls
  throw new Error('getRates called in fixed-rates mode')
}

const makeRequest = (
  body: unknown,
  query: Record<string, string> = {}
): ExpressRequest =>
  ({
    method: 'POST',
    path: '/',
    headers: {},
    req: { body, query },
    res: {}
  } as unknown as ExpressRequest)

const parse = (body: unknown): any => JSON.parse(body as string)

// Feed the router's cross-chain mapping through the same synced document
// the server loads it from:
let rev = 0
const syncCrossChain = async (mapping: object): Promise<void> => {
  ++rev
  const fakeDb: any = {
    get: async (id: string) => ({ _id: id, _rev: `${rev}-test`, ...mapping }),
    insert: async () => ({ rev: `${rev}-test` })
  }
  await routerSyncedDocuments[0].sync(fakeDb)
}

describe('fixed-rates routes', () => {
  beforeEach(() => {
    config.fixedRates = fixed
    getRatesCalls = 0
    mutableGetRates.getRates = throwingGetRates
  })
  afterEach(async () => {
    config.fixedRates = originalFixedRates
    mutableGetRates.getRates = realGetRates
    await syncCrossChain({})
  })

  it('answers ratesV3 from the config with cross-chain remapping', async () => {
    await syncCrossChain({
      [`polygon_${polygonUsdc}`]: {
        sourceChain: 'polygon',
        destChain: 'ethereum',
        currencyCode: 'USDC',
        tokenId: USDC
      }
    })
    const response = await ratesV3(
      makeRequest({
        targetFiat: 'EUR',
        crypto: [
          { asset: { pluginId: 'bitcoin', tokenId: null } },
          { asset: { pluginId: 'ethereum', tokenId: null } },
          { asset: { pluginId: 'polygon', tokenId: polygonUsdc } }
        ],
        fiat: [{ fiatCode: 'USD' }, { fiatCode: 'MXN' }]
      })
    )
    assert.strictEqual(response.status, undefined)
    const body = parse(response.body)
    assert.strictEqual(body.targetFiat, 'EUR')
    assert.deepEqual(
      body.crypto.map((c: any) => [
        c.asset.pluginId,
        c.asset.tokenId ?? null,
        c.rate
      ]),
      [
        ['bitcoin', null, 54000],
        ['ethereum', null, 9000],
        // The polygon token is answered as its ethereum canonical asset:
        ['polygon', polygonUsdc, 0.9]
      ]
    )
    assert.deepEqual(
      body.fiat.map((f: any) => [f.fiatCode, f.rate]),
      [
        ['USD', 0.9],
        ['MXN', 0.9]
      ]
    )
    assert.isString(body.crypto[0].isoDate)
    assert.strictEqual(getRatesCalls, 0)
  })

  it('answers v2 pairs through ratesV3', async () => {
    const pairs = [
      'BTC_iso:USD',
      'BTC_iso:EUR',
      'iso:EUR_BTC',
      'iso:EUR_iso:USD',
      'iso:MXN_iso:EUR',
      'BTC_ETH',
      'USDC_iso:EUR'
    ]
    const response = await ratesV2(
      makeRequest({ data: pairs.map(currency_pair => ({ currency_pair })) })
    )
    const { data } = parse(response.body)
    assert.deepEqual(
      data.map((d: any) => d.currency_pair),
      pairs
    )
    const rates = data.map((d: any) => Number(d.exchangeRate))
    assert.strictEqual(data[0].exchangeRate, '60000')
    assert.strictEqual(data[1].exchangeRate, '54000')
    assert.closeTo(rates[2], 1 / 54000, 1e-15)
    assert.closeTo(rates[3], 1 / 0.9, 1e-12)
    assert.closeTo(rates[4], 0.9, 1e-12)
    assert.strictEqual(data[5].exchangeRate, '6')
    // USDC maps through v2CurrencyCodeMap to its ethereum token override:
    assert.closeTo(rates[6], 0.9, 1e-12)
    for (const d of data) assert.isUndefined(d.error)
    assert.strictEqual(getRatesCalls, 0)
  })

  it('answers a single v2 pair through rateV2', async () => {
    const response = await rateV2(
      makeRequest(undefined, { currency_pair: 'BTC_iso:EUR' })
    )
    const body = parse(response.body)
    assert.strictEqual(body.currency_pair, 'BTC_iso:EUR')
    assert.strictEqual(body.exchangeRate, '54000')
  })

  it('answers a malformed v2 pair with an error, as today', async () => {
    const response = await rateV2(
      makeRequest(undefined, { currency_pair: 'BTC' })
    )
    assert.strictEqual(response.status, 400)
    assert.match(
      parse(response.body).error,
      /currency_pair query param malformed/
    )
  })

  it('answers a v2 code it does not know with no rate, as today', async () => {
    const pairs = [
      'NOTACOIN_iso:USD',
      'BTC_NOTACOIN',
      'BTC_iso:XYZ',
      'iso:XYZ_iso:EUR',
      'BTC_iso:EUR',
      'BTC_iso:GGP',
      'BTC_iso:VEF'
    ]
    const response = await ratesV2(
      makeRequest({ data: pairs.map(currency_pair => ({ currency_pair })) })
    )
    const { data } = parse(response.body)
    assert.deepEqual(
      data.map((d: any) => [d.currency_pair, d.exchangeRate, d.error]),
      [
        ['NOTACOIN_iso:USD', null, 'No rate found for NOTACOIN'],
        ['BTC_NOTACOIN', null, 'No rate found for NOTACOIN'],
        ['BTC_iso:XYZ', null, 'No rate found for XYZ'],
        ['iso:XYZ_iso:EUR', null, 'No rate found for XYZ'],
        ['BTC_iso:EUR', '54000', undefined],
        // Fiats today's server prices, though the runtime's list lacks them:
        ['BTC_iso:GGP', '60000', undefined],
        ['BTC_iso:VEF', '60000', undefined]
      ]
    )

    const single = await rateV2(
      makeRequest(undefined, { currency_pair: 'NOTACOIN_iso:USD' })
    )
    const body = parse(single.body)
    assert.strictEqual(body.exchangeRate, null)
    assert.strictEqual(body.error, 'No rate found for NOTACOIN')
    assert.strictEqual(getRatesCalls, 0)
  })

  it('still calls getRates when fixedRates is absent', async () => {
    config.fixedRates = undefined
    const calls: string[] = []
    mutableGetRates.getRates = async params => {
      calls.push(params.targetFiat)
      return {
        ...params,
        crypto: params.crypto.map(c => ({ ...c, rate: 123 }))
      }
    }
    const response = await ratesV3(
      makeRequest({
        targetFiat: 'USD',
        crypto: [{ asset: { pluginId: 'bitcoin', tokenId: null } }],
        fiat: []
      })
    )
    assert.deepEqual(calls, ['USD'])
    assert.strictEqual(parse(response.body).crypto[0].rate, 123)
  })
})

describe('idleForFixedRates', () => {
  it('runs no engine and stays up, idle', () => {
    const logs: unknown[] = []
    const realLog = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.join(' '))
    }
    let idle: ReturnType<typeof idleForFixedRates> | undefined
    try {
      idle = idleForFixedRates(fixed)
      assert.isTrue(idle.started)
    } finally {
      console.log = realLog
      idle?.stop()
    }
    assert.deepEqual(logs, ['fixed rates: no engines run'])
  })

  it('refuses an invalid config before idling', () => {
    assert.throws(() => {
      idleForFixedRates({ default: 0, overrides: [] })
    }, /fixedRates\.default/)
  })
})

describe('engines entry', () => {
  const realLog = console.log
  let calls: string[] = []
  const steps = {
    bootstrapV3SyncedDocs: async () => {
      calls.push('bootstrap')
    },
    startEngines: () => {
      calls.push('engines')
    }
  }
  beforeEach(() => {
    calls = []
    console.log = () => {}
  })
  afterEach(() => {
    config.fixedRates = originalFixedRates
    console.log = realLog
  })

  it('bootstraps nothing and starts no engine with fixedRates', async () => {
    config.fixedRates = fixed
    const idle = await main(steps)
    idle?.stop()
    assert.isDefined(idle)
    assert.deepEqual(calls, [])
  })

  it('bootstraps, then starts the engines, without fixedRates', async () => {
    config.fixedRates = undefined
    assert.isUndefined(await main(steps))
    assert.deepEqual(calls, ['bootstrap', 'engines'])
  })
})
