import { assert } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type { ExpressRequest } from 'serverlet/express'

import { config } from '../src/config'
import * as getRatesModule from '../src/v3/getRates'
import { ratesV2 } from '../src/v3/legacyRouter'
import { ratesV3 } from '../src/v3/router'
import type { GetRatesFunc } from '../src/v3/types'
import { toCryptoKey } from '../src/v3/utils'

/** What the providers answer: US dollars per unit, by crypto key. */
const usdPerCrypto: Record<string, number> = {
  bitcoin: 60000,
  ethereum: 2500,
  litecoin: 80
}
const usdPerFiat: Record<string, number> = { CAD: 0.731, EUR: 1.084 }

/**
 * What a currency site quotes on the same day: units per US dollar.
 * It is another source, so it differs a little from the providers.
 */
const marketPerUsd: Record<string, number> = { CAD: 1.372, EUR: 0.918 }

const portfolio = [
  { pluginId: 'bitcoin', currencyCode: 'BTC', amount: 0.25 },
  { pluginId: 'ethereum', currencyCode: 'ETH', amount: 3 },
  { pluginId: 'litecoin', currencyCode: 'LTC', amount: 40 }
]

const makeRequest = (body: unknown): ExpressRequest =>
  ({
    method: 'POST',
    path: '/',
    headers: {},
    req: { body, query: {} },
    res: {}
  } as unknown as ExpressRequest)

/** Reads an answer. The routes report every error as a status and a body. */
const parse = (response: { status?: number; body?: unknown }): any => {
  assert.strictEqual(response.status, undefined, String(response.body))
  return JSON.parse(response.body as string)
}

/** Prices the coins with a v3 request, in portfolio order. */
const requestV3 = async (
  targetFiat: string,
  fiat: Array<{ fiatCode: string }> = []
): Promise<{ rates: number[]; fiat: Array<{ rate: number }> }> => {
  const response = await ratesV3(
    makeRequest({
      targetFiat,
      crypto: portfolio.map(({ pluginId }) => ({
        asset: { pluginId, tokenId: null }
      })),
      fiat
    })
  )
  const body = parse(response)
  const rates = portfolio.map(
    ({ pluginId }) =>
      body.crypto.find((c: any) => c.asset.pluginId === pluginId).rate
  )
  return { rates, fiat: body.fiat }
}

/**
 * The coins' prices as the Edge app works them out. The app asks for every
 * rate in US dollars, its own fiat included, and divides.
 */
const ratesInApp = async (fiatCode: string): Promise<number[]> => {
  if (fiatCode === 'USD') return (await requestV3('USD')).rates
  const { rates, fiat } = await requestV3('USD', [{ fiatCode }])
  return rates.map(rate => rate / fiat[0].rate)
}

/** The coins' prices, with the server converting to the target fiat. */
const ratesFromV3 = async (fiatCode: string): Promise<number[]> =>
  (await requestV3(fiatCode)).rates

/** The coins' prices, from the v2 currency pairs. */
const ratesFromV2 = async (fiatCode: string): Promise<number[]> => {
  const date = '2026-11-05T12:00:00.000Z'
  const pairs = portfolio.map(
    ({ currencyCode }) => `${currencyCode}_iso:${fiatCode}`
  )
  const response = await ratesV2(
    makeRequest({
      data: pairs.map(currency_pair => ({ currency_pair, date }))
    })
  )
  const { data } = parse(response)
  return pairs.map(pair =>
    Number(data.find((d: any) => d.currency_pair === pair).exchangeRate)
  )
}

const totalOf = (rates: number[]): number =>
  portfolio.reduce((total, { amount }, i) => total + amount * rates[i], 0)

const assertWithin5Percent = (actual: number, expected: number): void => {
  assert.closeTo(actual, expected, expected * 0.05)
}

describe('fiat totals', () => {
  // The router reads `getRates` through the module's exports at call time,
  // so replacing the export stubs it:
  const mutableGetRates = getRatesModule as { getRates: GetRatesFunc }
  const realGetRates = mutableGetRates.getRates
  const originalFixedRates = config.fixedRates

  beforeEach(() => {
    config.fixedRates = undefined
    mutableGetRates.getRates = async params => {
      // The router only asks the providers for US dollar rates:
      assert.strictEqual(params.targetFiat, 'USD')
      return {
        ...params,
        crypto: params.crypto.map(c => ({
          ...c,
          rate: usdPerCrypto[toCryptoKey(c.asset)]
        })),
        fiat: params.fiat.map(f => ({ ...f, rate: usdPerFiat[f.fiatCode] }))
      }
    }
  })
  afterEach(() => {
    config.fixedRates = originalFixedRates
    mutableGetRates.getRates = realGetRates
  })

  const routes = [
    { name: 'app', getRates: ratesInApp },
    { name: 'v3', getRates: ratesFromV3 },
    { name: 'v2', getRates: ratesFromV2 }
  ]
  for (const { name, getRates } of routes) {
    for (const fiatCode of ['CAD', 'EUR']) {
      it(`C779622: ${name} totals in ${fiatCode} agree with US dollars at the market rate`, async () => {
        const inUsd = await getRates('USD')
        // 0.25 BTC, 3 ETH and 40 LTC:
        assert.closeTo(totalOf(inUsd), 15000 + 7500 + 3200, 1e-6)

        const inFiat = await getRates(fiatCode)
        const market = marketPerUsd[fiatCode]
        assertWithin5Percent(totalOf(inFiat), totalOf(inUsd) * market)

        // A coin the server left in dollars could hide in the total:
        inFiat.forEach((rate, i) => {
          assertWithin5Percent(rate, inUsd[i] * market)
        })
      })
    }
  }
})
