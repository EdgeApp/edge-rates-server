import { assert } from 'chai'
import { describe, it } from 'mocha'

import { apiProviders } from '../src/v3/providers/allProviders'
import { parseCurrentRates as parseCoingecko } from '../src/v3/providers/coingecko/coingecko'
import {
  parseCurrentRates as parseCoinmarketcap,
  parseHistoricalRates
} from '../src/v3/providers/coinmarketcap/coinmarketcap'

describe('assets without a live price', () => {
  const rightNow = new Date('2026-12-17T06:00:00.000Z')
  const daysAgo = (days: number): number =>
    rightNow.getTime() / 1000 - days * 24 * 60 * 60

  it('should skip coingecko preview, zero and delisted prices', () => {
    const rates = parseCoingecko(
      {
        live: { usd: 0.0825, last_updated_at: daysAgo(0) },
        quiet: { usd: 2, last_updated_at: daysAgo(29) },
        undated: { usd: 3 },
        preview: {},
        missing: { usd: null, last_updated_at: null },
        zero: { usd: 0, last_updated_at: daysAgo(0) },
        delisted: { usd: 4, last_updated_at: daysAgo(31) }
      },
      rightNow
    )
    assert.deepEqual(rates, { live: 0.0825, quiet: 2, undated: 3 })
  })

  it('should skip coinmarketcap inactive and zero prices', () => {
    const rates = parseCoinmarketcap({
      data: {
        '1': { is_active: 1, quote: { USD: { price: 100 } } },
        '7': { is_active: 0, quote: { USD: { price: null } } },
        '8': { is_active: 1, quote: { USD: { price: 0 } } }
      }
    })
    assert.deepEqual(rates, { '1': 100 })
  })

  it('should keep the other historical prices when some are missing', () => {
    const quote = (price: number | null): unknown => ({
      quotes: [{ timestamp: '2026-12-14', quote: { USD: { price } } }]
    })
    const rates = parseHistoricalRates({
      data: {
        '1': quote(100),
        '7': { quotes: [] },
        '8': quote(0),
        '9': quote(null)
      }
    })
    assert.deepEqual(rates, { '1': 100 })
  })

  it('should ask coinstore after coinmarketcap and coingecko', () => {
    const order = apiProviders.map(({ providerId }) => providerId)
    assert.isAbove(order.indexOf('coinstore'), order.indexOf('coinmarketcap'))
    assert.isAbove(order.indexOf('coinstore'), order.indexOf('coingecko'))
  })
})
