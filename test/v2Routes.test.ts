import { assert } from 'chai'
import { beforeEach, describe, it } from 'mocha'

import { knownFailure } from './util/knownFailure'
import { NOW, useRatesServer } from './util/ratesServer'
import {
  coingecko,
  coinmarketcap,
  currencyconverter,
  openexchangerates
} from './util/replies'

const ISSUES = 'https://github.com/EdgeApp/edge-rates-server/issues'

describe('v2 routes', function () {
  this.timeout(30000)
  const server = useRatesServer()

  it('prices pairs with what the providers answer', async () => {
    // Bitcoin and Ethereum:
    server.replies.coinmarketcap = coinmarketcap({ 1: 60000, 1027: 2400 })
    server.replies.currencyconverter = currencyconverter({ EUR: 1.25 })
    const date = '2026-11-05T11:58:00.000Z'
    const expected: Record<string, number | null> = {
      'BTC_iso:USD': 60000,
      'BTC_iso:EUR': 48000,
      'iso:USD_ETH': 1 / 2400,
      BTC_ETH: 25,
      'NOSUCHCOIN_iso:USD': null,
      'BTC_iso:ZZZ': null
    }
    const pairs = Object.keys(expected)
    const { status, body } = await server.post('/v2/exchangeRates', {
      data: pairs.map(currency_pair => ({ currency_pair, date }))
    })
    assert.strictEqual(status, 200)
    assert.deepEqual(
      body.data.map((row: any) => row.currency_pair),
      pairs
    )
    for (const { currency_pair, exchangeRate, error, ...rest } of body.data) {
      assert.deepEqual(rest, { date }, currency_pair)
      const rate = expected[currency_pair]
      if (rate == null) {
        assert.isNull(exchangeRate, currency_pair)
        assert.match(error, /^No rate found for (NOSUCHCOIN|ZZZ)$/)
      } else {
        // The app reads a string:
        assert.isString(exchangeRate, currency_pair)
        assert.closeTo(Number(exchangeRate), rate, rate * 1e-9, currency_pair)
        assert.isUndefined(error, currency_pair)
      }
    }
  })

  it('prices one pair by query', async () => {
    server.replies.coinmarketcap = coinmarketcap({ 1: 60000 })
    const { status, body } = await server.get(
      '/v2/exchangeRate?currency_pair=BTC_iso:USD'
    )
    assert.strictEqual(status, 200)
    assert.strictEqual(body.currency_pair, 'BTC_iso:USD')
    assert.strictEqual(body.exchangeRate, '60000')
    // Without a date, it is the current price:
    assert.deepEqual(
      server.calls.map(call => call.path),
      ['/v2/cryptocurrency/quotes/latest']
    )
  })

  knownFailure(
    `${ISSUES}/140`,
    'asks CoinGecko for the current price when a pair has no date',
    /^expected '\/api\/v3\/coins\/bitcoin\/history' to equal/,
    async () => {
      server.replies.coinmarketcap = coinmarketcap({})
      server.replies.coingecko = coingecko({ bitcoin: 60000 })
      const { body } = await server.get(
        '/v2/exchangeRate?currency_pair=BTC_iso:USD'
      )
      assert.strictEqual(body.exchangeRate, '60000')
      const paths = server.calls
        .filter(call => call.provider === 'coingecko')
        .map(call => call.path)
      assert.strictEqual(paths.join(), '/api/v3/simple/price')
    }
  )

  knownFailure(
    `${ISSUES}/136`,
    'has no rate when the fiat rate is zero',
    /expected 'Infinity' to equal null/,
    async () => {
      server.replies.coinmarketcap = coinmarketcap({ 1: 60000 })
      server.replies.currencyconverter = currencyconverter({ EUR: 0 })
      const { body } = await server.get(
        '/v2/exchangeRate?currency_pair=BTC_iso:EUR'
      )
      assert.isNull(body.exchangeRate)
      assert.strictEqual(body.error, 'No rate found for EUR')
    }
  )

  it('refuses a malformed pair and a future date', async () => {
    const date = '2026-11-06T12:00:00.000Z'
    for (const row of [
      { currency_pair: 'BTC' },
      { currency_pair: 'BTC_iso:USD', date },
      { currency_pair: 'BTC_iso:USD', date: 'yesterday' }
    ]) {
      const { status } = await server.post('/v2/exchangeRates', { data: [row] })
      assert.strictEqual(status, 400, JSON.stringify(row))
    }
    const { status } = await server.get('/v2/exchangeRate')
    assert.strictEqual(status, 400)
    assert.lengthOf(server.calls, 0)
  })

  describe('coin ranks', () => {
    const makeMarket = (rank: number): object => ({
      assetId: `coin${rank}`,
      currencyCode: `C${rank}`,
      rank,
      price: 1000 - rank,
      marketCap: 1e9 - rank,
      high24h: 1100,
      low24h: 900,
      priceChange24h: -20,
      marketCapChange24h: -4000,
      allTimeHigh: 2000,
      allTimeLow: 10,
      volume24h: 1e6 - rank,
      circulatingSupply: 5000,
      totalSupply: 6000,
      maxSupply: 7000
    })

    beforeEach(() => {
      server.redis.set(
        'coinrank_iso:USD',
        JSON.stringify({
          lastUpdate: NOW.toISOString(),
          markets: Array.from({ length: 250 }, (_, i) => makeMarket(i + 1))
        })
      )
      server.replies.openexchangerates = openexchangerates({ EUR: 0.5 })
    })

    it('gives pages in rank order, in the fiat asked for', async () => {
      for (const start of [1, 101]) {
        const { status, body } = await server.get(
          `/v2/coinrank?fiatCode=iso:EUR&start=${start}&length=100`
        )
        assert.strictEqual(status, 200)
        // The app files each row by its place in the page:
        for (let i = 0; i < 100; ++i) {
          const rank = start + i
          assert.strictEqual(body.data[i].rank, rank)
          assert.closeTo(body.data[i].price, (1000 - rank) / 2, 1e-9)
          assert.closeTo(body.data[i].marketCap, (1e9 - rank) / 2, 1e-3)
          assert.closeTo(body.data[i].volume24h, (1e6 - rank) / 2, 1e-6)
        }
      }
    })

    it('gives one coin, or a 404', async () => {
      const { body } = await server.get(
        '/v2/coinrankAsset/coin7?fiatCode=iso:EUR'
      )
      assert.strictEqual(body.data.assetId, 'coin7')
      assert.closeTo(body.data.price, 496.5, 1e-9)
      const { high24h, low24h, priceChange24h } = body.data
      assert.deepEqual([high24h, low24h, priceChange24h], [550, 450, -10])
      const { marketCapChange24h, allTimeHigh, allTimeLow } = body.data
      assert.deepEqual(
        [marketCapChange24h, allTimeHigh, allTimeLow],
        [-2000, 1000, 5]
      )
      const missing = await server.get('/v2/coinrankAsset/nope')
      assert.strictEqual(missing.status, 404)
    })

    const setOldEuros = (): void => {
      server.redis.set(
        'coinrank_iso:EUR',
        JSON.stringify({
          lastUpdate: '2026-11-05T11:00:00.000Z',
          markets: [{ ...makeMarket(7), price: 1 }]
        })
      )
    }

    it('converts again when the prices it has in that fiat are old', async () => {
      setOldEuros()
      const { body } = await server.get(
        '/v2/coinrankAsset/coin7?fiatCode=iso:EUR'
      )
      assert.closeTo(body.data.price, 496.5, 1e-9)
    })

    it('gives the old prices when the fiat has no rate', async () => {
      setOldEuros()
      server.replies.openexchangerates = undefined
      const { body } = await server.get(
        '/v2/coinrankAsset/coin7?fiatCode=iso:EUR'
      )
      assert.strictEqual(body.data.price, 1)
    })

    knownFailure(
      `${ISSUES}/143`,
      'counts converted prices as fresh',
      /^expected '2026-11-05T11:00:00\.000Z' to not equal/,
      async () => {
        setOldEuros()
        await server.get('/v2/coinrank?fiatCode=iso:EUR')
        const saved = server.redis.get('coinrank_iso:EUR') as string
        assert.notStrictEqual(
          JSON.parse(saved).lastUpdate,
          '2026-11-05T11:00:00.000Z'
        )
      }
    )

    it('has no coins rather than dollar prices when the fiat has no rate', async () => {
      server.replies.openexchangerates = undefined
      const { status } = await server.get('/v2/coinrank?fiatCode=iso:EUR')
      assert.strictEqual(status, 400)
    })

    knownFailure(
      `${ISSUES}/141`,
      "leaves a coin's supply alone when it converts the prices",
      /^expected \[ 2500, 3000, 3500 \] to deeply equal/,
      async () => {
        const { body } = await server.get(
          '/v2/coinrankAsset/coin7?fiatCode=iso:EUR'
        )
        const { circulatingSupply, totalSupply, maxSupply } = body.data
        assert.deepEqual(
          [circulatingSupply, totalSupply, maxSupply],
          [5000, 6000, 7000]
        )
      }
    )
  })
})
