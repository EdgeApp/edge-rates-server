import { assert } from 'chai'
import { describe, it } from 'mocha'

import { knownFailure } from './util/knownFailure'
import {
  NOW,
  type Provider,
  type ProviderCall,
  THIS_MINUTE,
  TODAY,
  USDC,
  useRatesServer
} from './util/ratesServer'
import {
  coingecko,
  coinmarketcap,
  coinstore,
  currencyconverter,
  midgard,
  openexchangerates
} from './util/replies'

// Bugs found by these tests; see `knownFailure`:
const ISSUES = 'https://github.com/EdgeApp/edge-rates-server/issues'

interface Asset {
  pluginId: string
  tokenId: string | null
}
const BTC: Asset = { pluginId: 'bitcoin', tokenId: null }
const ETH: Asset = { pluginId: 'ethereum', tokenId: null }
const LLD: Asset = { pluginId: 'liberland', tokenId: null }
const TCY: Asset = { pluginId: 'thorchainrune', tokenId: 'tcy' }

// Ids at CoinMarketCap:
const CMC = {
  BTC: '1',
  ETH: '1027',
  LLD: '35872',
  TCY: '37223',
  USDC: '3408'
}

/** The longest the app waits before it also asks another rates server. */
const APP_PATIENCE = 5000

describe('rate providers', function () {
  this.timeout(30000)
  const server = useRatesServer()

  /** The rates `/v3/rates` answers, in the order asked. */
  const getRates = async (
    crypto: Asset[],
    fiat: string[] = [],
    opts: { isoDate?: string; targetFiat?: string } = {}
  ): Promise<{
    crypto: Array<number | undefined>
    fiat: Array<number | undefined>
  }> => {
    const { isoDate, targetFiat = 'USD' } = opts
    const { status, body } = await server.post('/v3/rates', {
      targetFiat,
      crypto: crypto.map(asset => ({ isoDate, asset })),
      fiat: fiat.map(fiatCode => ({ isoDate, fiatCode }))
    })
    assert.strictEqual(status, 200)
    assert.strictEqual(body.targetFiat, targetFiat)
    const date = isoDate ?? THIS_MINUTE
    assert.sameDeepMembers(
      // The server leaves out a null token id, which means the same:
      body.crypto.map(({ isoDate, asset }: any) => ({
        isoDate,
        asset: { tokenId: null, ...asset }
      })),
      crypto.map(asset => ({ isoDate: date, asset }))
    )
    assert.sameDeepMembers(
      body.fiat.map(({ isoDate, fiatCode }: any) => ({ isoDate, fiatCode })),
      fiat.map(fiatCode => ({ isoDate: date, fiatCode }))
    )
    return {
      crypto: crypto.map(
        asset =>
          body.crypto.find(
            ({ asset: { pluginId, tokenId } }: any) =>
              pluginId === asset.pluginId && (tokenId ?? null) === asset.tokenId
          ).rate
      ),
      fiat: fiat.map(
        code => body.fiat.find((f: any) => f.fiatCode === code).rate
      )
    }
  }

  const callsTo = (provider: Provider): ProviderCall[] =>
    server.calls.filter(call => call.provider === provider)

  const redisHash = (key: string): object => {
    const hash = server.redis.get(key)
    return hash instanceof Map ? Object.fromEntries(hash) : {}
  }

  /** Every rate in Redis and CouchDB, under whatever time. */
  const getSaved = async (): Promise<unknown[]> => {
    await server.settle()
    const out: unknown[] = []
    for (const hash of server.redis.values()) {
      if (hash instanceof Map) out.push(...hash.values())
    }
    for (const { crypto, fiat } of server.stored.values()) {
      for (const { USD } of Object.values<any>({ ...crypto, ...fiat })) {
        out.push(USD)
      }
    }
    return out
  }

  const assertNothingSaved = async (): Promise<void> => {
    assert.deepEqual(await getSaved(), [])
  }

  const assertSavedUsable = async (): Promise<void> => {
    for (const rate of await getSaved()) assert.isAbove(Number(rate), 0)
  }

  describe('prices', () => {
    it('asks CoinMarketCap for current prices, tokens and chains that share a coin included', async () => {
      server.replies.coinmarketcap = coinmarketcap({
        [CMC.BTC]: 60000.5,
        [CMC.ETH]: 2500,
        [CMC.USDC]: 0.9998
      })
      const base = { pluginId: 'base', tokenId: null }
      const usdc = { pluginId: 'ethereum', tokenId: USDC }
      const { crypto } = await getRates([BTC, ETH, base, usdc])
      assert.deepEqual(crypto, [60000.5, 2500, 2500, 0.9998])

      const [call, ...others] = callsTo('coinmarketcap')
      assert.lengthOf(others, 0)
      assert.strictEqual(call.path, '/v2/cryptocurrency/quotes/latest')
      assert.sameMembers(call.query.id.split(','), [CMC.BTC, CMC.ETH, CMC.USDC])
      assert.strictEqual(call.query.convert, 'USD')
      assert.strictEqual(call.headers['x-cmc_pro_api_key'], 'cmc-key')
    })

    for (const { isoDate, start, interval } of [
      {
        // 89 days ago:
        isoDate: '2026-08-08T10:07:30.000Z',
        start: '2026-08-08T10:05:00.000Z',
        interval: '5m'
      },
      {
        // 91 days ago:
        isoDate: '2026-08-06T10:07:30.000Z',
        start: '2026-08-06T10:05:00.000Z',
        interval: 'daily'
      }
    ]) {
      it(`asks CoinMarketCap for a past price, with the ${interval} interval`, async () => {
        server.replies.coinmarketcap = coinmarketcap({
          [CMC.BTC]: 50000,
          [CMC.ETH]: 2000
        })
        const { crypto } = await getRates([ETH], [], { isoDate })
        assert.deepEqual(crypto, [2000])
        const [{ path, query }] = callsTo('coinmarketcap')
        assert.strictEqual(path, '/v2/cryptocurrency/quotes/historical')
        assert.include(query.id.split(','), CMC.ETH)
        assert.strictEqual(query.time_start, start)
        assert.strictEqual(query.interval, interval)
      })
    }

    it('asks CoinGecko for current prices', async () => {
      server.replies.coingecko = coingecko({ bitcoin: 60000, tcy: 0.15 })
      const { crypto } = await getRates([BTC, TCY])
      assert.deepEqual(crypto, [60000, 0.15])
      const [call, ...others] = callsTo('coingecko')
      assert.lengthOf(others, 0)
      assert.strictEqual(call.path, '/api/v3/simple/price')
      assert.sameMembers(call.query.ids.split(','), ['bitcoin', 'tcy'])
      assert.strictEqual(call.query.vs_currencies, 'usd')
      assert.strictEqual(call.headers['x-cg-pro-api-key'], 'gecko-key')
    })

    it("asks CoinGecko for a past day's price", async () => {
      server.replies.coingecko = coingecko({ bitcoin: 50000 })
      const isoDate = '2026-10-01T10:07:30.000Z'
      assert.deepEqual((await getRates([BTC], [], { isoDate })).crypto, [50000])
      const [{ path, query }] = callsTo('coingecko')
      assert.strictEqual(path, '/api/v3/coins/bitcoin/history')
      assert.strictEqual(query.date, '01-10-2026')
    })

    it('asks Coinstore for LLD only, and only for the current price', async () => {
      server.replies.coinstore = coinstore('0.75')
      assert.deepEqual((await getRates([LLD, BTC])).crypto, [0.75, undefined])
      const isoDate = '2026-10-01T10:07:30.000Z'
      assert.deepEqual((await getRates([LLD], [], { isoDate })).crypto, [0.5])
      const [call, ...others] = callsTo('coinstore')
      assert.lengthOf(others, 0)
      assert.strictEqual(call.path, '/api/v1/market/trade/LLDUSDT')
    })

    it('asks Midgard for TCY only, and only for the current price', async () => {
      server.replies.midgard = midgard('0.1534')
      assert.deepEqual((await getRates([TCY, BTC])).crypto, [0.1534, undefined])
      const isoDate = '2026-10-01T10:07:30.000Z'
      await getRates([TCY, BTC], [], { isoDate })
      assert.lengthOf(callsTo('midgard'), 1)
      assert.strictEqual(callsTo('midgard')[0].path, '/v2/pool/THOR.TCY')
    })

    it('has constant rates for any date', async () => {
      const asset = { pluginId: 'testcoin', tokenId: null }
      assert.deepEqual((await getRates([asset])).crypto, [0.25])
      const isoDate = '2020-01-01T00:00:00.000Z'
      assert.deepEqual((await getRates([asset], [], { isoDate })).crypto, [
        0.25
      ])
    })

    it('asks currencyconverter for current and past fiat rates', async () => {
      server.replies.currencyconverter = currencyconverter({
        EUR: 1.08,
        JPY: 0.0066
      })
      assert.deepEqual(
        (await getRates([], ['EUR', 'JPY'])).fiat,
        [1.08, 0.0066]
      )
      const isoDate = '2026-10-01T10:07:30.000Z'
      assert.deepEqual((await getRates([], ['EUR'], { isoDate })).fiat, [1.08])
      const [current, past] = callsTo('currencyconverter')
      assert.sameMembers(current.query.q.split(','), ['EUR_USD', 'JPY_USD'])
      assert.strictEqual(current.query.apiKey, 'cc-key')
      assert.isUndefined(current.query.date)
      assert.strictEqual(past.query.date, '2026-10-01')
      assert.lengthOf(callsTo('openexchangerates'), 0)
    })

    it('turns the units per dollar of Open Exchange Rates into dollars per unit', async () => {
      server.replies.openexchangerates = openexchangerates({
        EUR: 0.8,
        JPY: 160
      })
      const { fiat } = await getRates([], ['EUR', 'JPY'])
      assert.deepEqual(fiat, [1.25, 0.00625])
      const [{ path, headers }] = callsTo('openexchangerates')
      assert.strictEqual(path, '/api/latest.json')
      assert.strictEqual(headers.authorization, 'Token oxr-key')
    })

    it('does not take the latest table of Open Exchange Rates for a past date', async () => {
      server.replies.openexchangerates = openexchangerates({ EUR: 0.8 })
      const isoDate = '2026-10-01T10:07:30.000Z'
      const { fiat } = await getRates([], ['EUR'], { isoDate })
      assert.deepEqual(fiat, [undefined])
      await assertNothingSaved()
    })
  })

  it('gives each date of a request its own rate, from wherever it comes', async () => {
    const bitcoin: Record<string, number> = {
      '2026-10-01': 50000,
      '2026-10-02': 51000,
      '2026-11-05': 60000
    }
    const euro: Record<string, number> = {
      '2026-10-01': 1.01,
      '2026-10-02': 1.02,
      '2026-11-05': 1.08
    }
    const dates = [
      '2026-10-01T10:00:00.000Z',
      '2026-10-02T10:00:00.000Z',
      THIS_MINUTE
    ]
    const assertRates = async (from: string): Promise<void> => {
      const { body } = await server.post('/v3/rates', {
        targetFiat: 'USD',
        crypto: dates.map(isoDate => ({ isoDate, asset: BTC })),
        fiat: dates.map(isoDate => ({ isoDate, fiatCode: 'EUR' }))
      })
      const ratesOf = (entries: any[]): object =>
        Object.fromEntries(
          entries.map(({ isoDate, rate }) => [isoDate.slice(0, 10), rate])
        )
      assert.deepEqual(ratesOf(body.crypto), bitcoin, from)
      assert.deepEqual(ratesOf(body.fiat), euro, from)
      await server.settle()
    }
    const fiatReply = currencyconverter({ EUR: euro })

    server.replies.currencyconverter = fiatReply
    server.replies.coingecko = call => {
      // CoinGecko puts the day first:
      const day = call.query.date?.split('-').reverse().join('-')
      return coingecko({ bitcoin: bitcoin[day ?? '2026-11-05'] })(call)
    }
    await assertRates('CoinGecko')
    // One for today, and one for both past days:
    assert.lengthOf(callsTo('currencyconverter'), 2)

    await server.reset()
    server.replies.currencyconverter = fiatReply
    server.replies.coinmarketcap = call => {
      const day = call.query.time_start?.slice(0, 10) ?? '2026-11-05'
      return coinmarketcap({ [CMC.BTC]: bitcoin[day] })(call)
    }
    await assertRates('CoinMarketCap')

    server.calls.length = 0
    await assertRates('Redis')
    server.redis.clear()
    await assertRates('CouchDB')
    assert.lengthOf(server.calls, 0)
  })

  describe('order', () => {
    it('uses the first provider when two disagree, and does not ask the second', async () => {
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
      server.replies.coingecko = coingecko({ bitcoin: 61000, ethereum: 2500 })
      assert.deepEqual((await getRates([BTC, ETH])).crypto, [60000, 2500])
      assert.deepEqual(
        callsTo('coingecko').map(({ query }) => query.ids),
        ['ethereum']
      )
    })

    it('uses the Midgard price of TCY before any other', async () => {
      server.replies.midgard = midgard('0.15')
      server.replies.coinmarketcap = coinmarketcap({ [CMC.TCY]: 0.3 })
      server.replies.coingecko = coingecko({ tcy: 0.2 })
      assert.deepEqual((await getRates([TCY])).crypto, [0.15])
    })

    it('uses the currencyconverter rate before that of Open Exchange Rates', async () => {
      server.replies.currencyconverter = currencyconverter({ EUR: 1.08 })
      server.replies.openexchangerates = openexchangerates({
        EUR: 0.8,
        GBP: 0.5
      })
      assert.deepEqual((await getRates([], ['EUR', 'GBP'])).fiat, [1.08, 2])
    })

    it('uses Redis, then CouchDB, then the providers', async () => {
      server.redis.set(
        `rates_data:${THIS_MINUTE}:crypto`,
        new Map([['bitcoin', '1000']])
      )
      server.redis.set(`rates_data:${TODAY}:fiat`, new Map([['EUR', '1.1']]))
      server.setStored(THIS_MINUTE, {
        crypto: { bitcoin: { USD: 2000 }, ethereum: { USD: 200 } },
        fiat: {}
      })
      server.setStored(TODAY, {
        crypto: {},
        fiat: { EUR: { USD: 1.2 }, GBP: { USD: 1.3 } }
      })
      server.replies.coinmarketcap = coinmarketcap({
        [CMC.BTC]: 3000,
        [CMC.ETH]: 300,
        [CMC.LLD]: 0.3
      })
      server.replies.currencyconverter = currencyconverter({
        EUR: 1.4,
        GBP: 1.5,
        JPY: 0.0066
      })
      const { crypto, fiat } = await getRates(
        [BTC, ETH, LLD],
        ['EUR', 'GBP', 'JPY']
      )
      assert.deepEqual(crypto, [1000, 200, 0.3])
      assert.deepEqual(fiat, [1.1, 1.3, 0.0066])
      assert.sameMembers(
        server.calls.map(({ query }) => query.id ?? query.q),
        [CMC.LLD, 'JPY_USD']
      )
    })
  })

  describe('failures', () => {
    const failures = [
      { name: 'a 500', reply: { status: 500, body: { error: 'down' } } },
      { name: 'a web page', reply: { body: '<html>Maintenance</html>' } },
      { name: 'an empty object', reply: { body: {} } }
    ]
    for (const { name, reply } of failures) {
      it(`asks the next provider when one answers ${name}`, async () => {
        const fail = (): typeof reply => reply
        server.replies.midgard = fail
        server.replies.coinmarketcap = fail
        server.replies.currencyconverter = fail
        server.replies.coingecko = coingecko({ bitcoin: 60000, tcy: 0.2 })
        server.replies.openexchangerates = openexchangerates({ EUR: 0.8 })
        const { crypto, fiat } = await getRates([BTC, TCY], ['EUR'])
        assert.deepEqual(crypto, [60000, 0.2])
        assert.deepEqual(fiat, [1.25])

        await server.reset()
        server.replies.coingecko = fail
        server.replies.coinstore = fail
        assert.deepEqual((await getRates([LLD])).crypto, [0.5])
        assert.lengthOf(callsTo('coinstore'), 1)
      })
    }

    it('keeps the rates that came when another request to the provider fails', async () => {
      const past = '2026-10-01T10:00:00.000Z'
      const rateAt = (entries: any[], date: string): unknown =>
        entries.find(entry => entry.isoDate === date).rate
      const down = { status: 500, body: 'down' }
      const coins = coinmarketcap({ [CMC.BTC]: 50000 })
      const fiats = currencyconverter({ EUR: 1.01 })
      server.replies.coinmarketcap = call =>
        call.path.endsWith('/latest') ? down : coins(call)
      server.replies.currencyconverter = call =>
        call.query.date == null ? down : fiats(call)
      const { body } = await server.post('/v3/rates', {
        targetFiat: 'USD',
        crypto: [{ asset: BTC }, { isoDate: past, asset: BTC }],
        fiat: [{ fiatCode: 'EUR' }, { isoDate: past, fiatCode: 'EUR' }]
      })
      assert.isUndefined(rateAt(body.crypto, THIS_MINUTE))
      assert.strictEqual(rateAt(body.crypto, past), 50000)
      assert.isUndefined(rateAt(body.fiat, THIS_MINUTE))
      assert.strictEqual(rateAt(body.fiat, past), 1.01)

      // The other way around:
      await server.reset()
      const current = coinmarketcap({ [CMC.BTC]: 60000 })
      server.replies.coinmarketcap = call =>
        call.path.endsWith('/historical') ? down : current(call)
      const today = await server.post('/v3/rates', {
        targetFiat: 'USD',
        crypto: [{ asset: BTC }, { isoDate: past, asset: BTC }],
        fiat: []
      })
      assert.strictEqual(rateAt(today.body.crypto, THIS_MINUTE), 60000)
      assert.isUndefined(rateAt(today.body.crypto, past))

      await server.reset()
      // CoinGecko takes one past coin at a time, and does not know Ethereum:
      server.replies.coingecko = coingecko({ bitcoin: 50000 })
      const { crypto } = await getRates([ETH, BTC], [], { isoDate: past })
      assert.deepEqual(crypto, [undefined, 50000])
    })

    it('asks CoinGecko again when it says there were too many requests', async () => {
      const answer = coingecko({ bitcoin: 60000 })
      server.replies.coingecko = call =>
        callsTo('coingecko').length === 1
          ? { status: 429, body: 'Throttled' }
          : answer(call)
      assert.deepEqual((await getRates([BTC])).crypto, [60000])
    })

    it('gives up on CoinGecko after three such answers', async () => {
      server.replies.coingecko = () => ({ status: 429, body: 'Throttled' })
      server.replies.coinstore = coinstore('0.75')
      assert.deepEqual((await getRates([LLD])).crypto, [0.75])
      assert.lengthOf(callsTo('coingecko'), 3)
    })

    knownFailure(
      `${ISSUES}/138`,
      'asks CoinMarketCap again when it says there were too many requests',
      /expected \[ undefined \] to deeply equal \[ 60000 \]/,
      async () => {
        const status = {
          timestamp: NOW.toISOString(),
          error_code: 1008,
          error_message:
            "You've exceeded your API Key's HTTP request rate limit."
        }
        const answer = coinmarketcap({ [CMC.BTC]: 60000 })
        server.replies.coinmarketcap = call =>
          callsTo('coinmarketcap').length === 1
            ? { status: 429, body: { status } }
            : answer(call)
        assert.deepEqual((await getRates([BTC])).crypto, [60000])
      }
    )

    it('answers each asset without a rate when every provider is down', async () => {
      const { crypto, fiat } = await getRates([BTC, TCY], ['EUR'])
      assert.deepEqual(crypto, [undefined, undefined])
      assert.deepEqual(fiat, [undefined])
      await assertNothingSaved()
    })
  })

  describe('late answers', () => {
    /** Fails unless an answer comes before the app would stop waiting. */
    const inTime = async <T>(answer: Promise<T>): Promise<T> => {
      let timer: any
      const tooLate = new Promise<void>(resolve => {
        timer = setTimeout(resolve, APP_PATIENCE)
      }).then(() => {
        assert.fail(`no answer in ${APP_PATIENCE} ms`)
      })
      try {
        return (await Promise.race([answer, tooLate])) as T
      } finally {
        clearTimeout(timer)
      }
    }
    const NO_ANSWER = /^no answer in/

    it('goes on without currencyconverter and Coinstore when they hang', async () => {
      server.replies.currencyconverter = () => 'hang'
      server.replies.coinstore = () => 'hang'
      server.replies.openexchangerates = openexchangerates({ EUR: 0.8 })
      // Both at once, so that each has the whole wait to itself:
      const [{ fiat }, { crypto }] = await Promise.all([
        inTime(getRates([], ['EUR'])),
        inTime(getRates([LLD]))
      ])
      assert.deepEqual(fiat, [1.25])
      assert.deepEqual(crypto, [0.5])
    })

    it('goes on without Open Exchange Rates when it hangs', async () => {
      // It is asked because currencyconverter is down:
      server.replies.openexchangerates = () => 'hang'
      assert.deepEqual((await inTime(getRates([], ['EUR']))).fiat, [undefined])
    })

    knownFailure(
      `${ISSUES}/137`,
      'goes on without currencyconverter and Open Exchange Rates when both hang',
      NO_ANSWER,
      async () => {
        server.replies.currencyconverter = () => 'hang'
        server.replies.openexchangerates = () => 'hang'
        const { fiat } = await inTime(getRates([], ['EUR']))
        assert.deepEqual(fiat, [undefined])
      }
    )

    knownFailure(
      `${ISSUES}/137`,
      'goes on without currencyconverter when it hangs for several past days',
      NO_ANSWER,
      async () => {
        server.replies.currencyconverter = () => 'hang'
        const days = ['2026-10-01', '2026-10-02'].map(day => ({
          isoDate: `${day}T00:00:00.000Z`,
          fiatCode: 'EUR'
        }))
        const { body } = await inTime(
          server.post('/v3/rates', {
            targetFiat: 'USD',
            crypto: [],
            fiat: days
          })
        )
        assert.sameDeepMembers(body.fiat, days)
      }
    )

    const hanging: Array<{ provider: Provider; asset: Asset; rate: number }> = [
      { provider: 'midgard', asset: TCY, rate: 0.2 },
      { provider: 'coinmarketcap', asset: LLD, rate: 0.7 },
      { provider: 'coingecko', asset: LLD, rate: 0.75 }
    ]
    for (const { provider, asset, rate } of hanging) {
      knownFailure(
        `${ISSUES}/137`,
        `goes on without ${provider} when it hangs`,
        NO_ANSWER,
        async () => {
          server.replies.coingecko = coingecko({
            tcy: 0.2,
            'liberland-lld': 0.7
          })
          server.replies.coinstore = coinstore('0.75')
          server.replies[provider] = () => 'hang'
          assert.deepEqual((await inTime(getRates([asset]))).crypto, [rate])
        }
      )
    }
  })

  describe('unusable prices', () => {
    it('are not taken from CoinMarketCap, CoinGecko or Coinstore', async () => {
      const day = 24 * 60 * 60
      const stale = NOW.getTime() / 1000 - 31 * day
      for (const bad of [0, -1, null]) {
        await server.reset()
        server.replies.coinmarketcap = coinmarketcap({ [CMC.LLD]: bad })
        server.replies.coingecko = coingecko({ 'liberland-lld': 0.7 })
        assert.deepEqual((await getRates([LLD])).crypto, [0.7], `CMC ${bad}`)
        await assertSavedUsable()
      }
      for (const reply of [
        coingecko({ 'liberland-lld': 0 }),
        coingecko({ 'liberland-lld': -1 }),
        coingecko({ 'liberland-lld': null }),
        coingecko({ 'liberland-lld': 0.7 }, stale)
      ]) {
        await server.reset()
        server.replies.coingecko = reply
        server.replies.coinstore = coinstore('0.75')
        assert.deepEqual((await getRates([LLD])).crypto, [0.75])
        await assertSavedUsable()
      }
      for (const bad of ['0', '-1', '']) {
        await server.reset()
        server.replies.coinstore = coinstore(bad)
        assert.deepEqual((await getRates([LLD])).crypto, [0.5], `LLD ${bad}`)
        await assertSavedUsable()
      }
    })

    it('are not taken from the past prices of CoinMarketCap or CoinGecko', async () => {
      const isoDate = '2026-10-01T10:07:30.000Z'
      for (const bad of [0, -1, null]) {
        await server.reset()
        server.replies.coinmarketcap = coinmarketcap({ [CMC.LLD]: bad })
        server.replies.coingecko = coingecko({ 'liberland-lld': 0.7 })
        const { crypto } = await getRates([LLD], [], { isoDate })
        assert.deepEqual(crypto, [0.7], `CoinMarketCap ${bad}`)
        await assertSavedUsable()

        await server.reset()
        server.replies.coingecko = coingecko({ 'liberland-lld': bad })
        const next = await getRates([LLD], [], { isoDate })
        assert.deepEqual(next.crypto, [0.5], `CoinGecko ${bad}`)
        await assertSavedUsable()
      }
    })

    it('are not saved', async () => {
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 0 })
      server.replies.coingecko = coingecko({ bitcoin: 0 })
      server.replies.openexchangerates = openexchangerates({ EUR: 0 })
      const { crypto, fiat } = await getRates([BTC], ['EUR'])
      assert.deepEqual([...crypto, ...fiat], [undefined, undefined])
      await assertNothingSaved()
    })

    // Each price is a test of its own, since one stops at its first failure.

    for (const { bad, answered } of [
      { bad: '0', answered: '0' },
      { bad: '-1', answered: '-1' },
      { bad: 'NaN', answered: 'null' },
      { bad: '', answered: 'null' }
    ]) {
      knownFailure(
        `${ISSUES}/136`,
        `are not taken from Midgard, such as '${bad}'`,
        new RegExp(`^expected \\[ ${answered} \\]`),
        async () => {
          server.replies.midgard = midgard(bad)
          server.replies.coingecko = coingecko({ tcy: 0.2 })
          assert.deepEqual((await getRates([TCY])).crypto, [0.2])
          await assertSavedUsable()
        }
      )
    }

    for (const bad of [0, -1]) {
      for (const isoDate of [undefined, '2026-10-01T10:07:30.000Z']) {
        knownFailure(
          `${ISSUES}/136`,
          `are not taken from currencyconverter for ${
            isoDate ?? 'today'
          }, such as ${bad}`,
          new RegExp(`^expected \\[ ${bad} \\]`),
          async () => {
            server.replies.currencyconverter = currencyconverter({ EUR: bad })
            const { fiat } = await getRates([], ['EUR'], { isoDate })
            assert.deepEqual(fiat, [undefined])
            await assertNothingSaved()
          }
        )
      }

      knownFailure(
        `${ISSUES}/136`,
        `are not taken from CouchDB, such as ${bad}`,
        new RegExp(`^expected \\[ ${bad}, ${bad} \\]`),
        async () => {
          server.setStored(THIS_MINUTE, {
            crypto: { bitcoin: { USD: bad } },
            fiat: {}
          })
          server.setStored(TODAY, { crypto: {}, fiat: { EUR: { USD: bad } } })
          server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
          server.replies.currencyconverter = currencyconverter({ EUR: 1.08 })
          const { crypto, fiat } = await getRates([BTC], ['EUR'])
          assert.deepEqual([...crypto, ...fiat], [60000, 1.08])
        }
      )
    }

    for (const { bad, answered } of [
      { bad: '0', answered: '0' },
      { bad: '-1', answered: '-1' },
      { bad: 'NaN', answered: 'null' }
    ]) {
      knownFailure(
        `${ISSUES}/136`,
        `are not taken from Redis, such as '${bad}'`,
        new RegExp(`^expected \\[ ${answered}, ${answered} \\]`),
        async () => {
          server.redis.set(
            `rates_data:${THIS_MINUTE}:crypto`,
            new Map([['bitcoin', bad]])
          )
          server.redis.set(`rates_data:${TODAY}:fiat`, new Map([['EUR', bad]]))
          server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
          server.replies.currencyconverter = currencyconverter({ EUR: 1.08 })
          const { crypto, fiat } = await getRates([BTC], ['EUR'])
          assert.deepEqual([...crypto, ...fiat], [60000, 1.08])
        }
      )
    }
  })

  knownFailure(
    `${ISSUES}/139`,
    'one unreadable saved price does not hide or block the others of its minute',
    /expected \[ 2500, 3000 \] to deeply equal \[ 2500, 2000 \]/,
    async () => {
      // What a price that is not a number is saved as:
      const bitcoin = { USD: null }
      const ethereum = { USD: 2000 }
      server.setStored(THIS_MINUTE, { crypto: { bitcoin, ethereum }, fiat: {} })
      server.replies.coinmarketcap = coinmarketcap({
        [CMC.BTC]: 2500,
        [CMC.ETH]: 3000
      })
      assert.deepEqual((await getRates([BTC, ETH])).crypto, [2500, 2000])
      await server.settle()
      assert.deepEqual(server.getStored(THIS_MINUTE).crypto, {
        bitcoin: { USD: 2500 },
        ethereum
      })
    }
  )

  describe('no price', () => {
    it('leaves an unknown asset or fiat without a rate beside known ones', async () => {
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
      server.replies.coingecko = coingecko({})
      server.replies.currencyconverter = currencyconverter({ EUR: 1.08 })
      server.replies.openexchangerates = openexchangerates({ EUR: 0.8 })
      const chain = { pluginId: 'nosuchchain', tokenId: null }
      const token = { pluginId: 'ethereum', tokenId: 'deadbeef' }
      const { crypto, fiat } = await getRates(
        [chain, BTC, token],
        ['ZZZ', 'EUR']
      )
      assert.deepEqual(crypto, [undefined, 60000, undefined])
      assert.deepEqual(fiat, [undefined, 1.08])
      assert.deepEqual(
        callsTo('coinmarketcap').map(({ query }) => query.id),
        [CMC.BTC]
      )
      assert.lengthOf(callsTo('coingecko'), 0)
      const [{ query }] = callsTo('currencyconverter')
      assert.sameMembers(query.q.split(','), ['ZZZ_USD', 'EUR_USD'])
    })

    it('has no rate for a future date, beside rates for today', async () => {
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
      server.replies.currencyconverter = currencyconverter({ EUR: 1.08 })
      const isoDate = '2026-11-06T12:00:00.000Z'
      const { body } = await server.post('/v3/rates', {
        targetFiat: 'USD',
        crypto: [{ isoDate, asset: BTC }, { asset: BTC }],
        fiat: [{ isoDate, fiatCode: 'EUR' }, { fiatCode: 'EUR' }]
      })
      const rateAt = (entries: any[], date: string): unknown =>
        entries.find(entry => entry.isoDate === date).rate
      assert.isUndefined(rateAt(body.crypto, isoDate))
      assert.isUndefined(rateAt(body.fiat, isoDate))
      assert.strictEqual(rateAt(body.crypto, THIS_MINUTE), 60000)
      assert.strictEqual(rateAt(body.fiat, THIS_MINUTE), 1.08)
      // One request each, for today's rates:
      assert.lengthOf(callsTo('coinmarketcap'), 1)
      assert.lengthOf(callsTo('currencyconverter'), 1)
    })

    it("converts to the target fiat at each date's own rate", async () => {
      const past = '2026-10-01T10:00:00.000Z'
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
      server.replies.currencyconverter = currencyconverter({
        EUR: { '2026-10-01': 1.25, '2026-11-05': 1.5 },
        GBP: 3
      })
      const { body } = await server.post('/v3/rates', {
        targetFiat: 'EUR',
        crypto: [{ asset: BTC }, { isoDate: past, asset: BTC }],
        fiat: [{ fiatCode: 'GBP' }, { isoDate: past, fiatCode: 'GBP' }]
      })
      const ratesOf = (entries: any[]): object =>
        Object.fromEntries(entries.map(({ isoDate, rate }) => [isoDate, rate]))
      assert.deepEqual(ratesOf(body.crypto), {
        [THIS_MINUTE]: 40000,
        [past]: 48000
      })
      assert.deepEqual(ratesOf(body.fiat), { [THIS_MINUTE]: 2, [past]: 2.4 })
    })

    it('never answers in dollars when the target fiat has no rate', async () => {
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
      const { crypto } = await getRates([BTC], [], { targetFiat: 'EUR' })
      assert.deepEqual(crypto, [undefined])
      // The dollar price was there:
      assert.deepEqual((await getRates([BTC])).crypto, [60000])
    })
  })

  describe('saving', () => {
    it('saves new prices in Redis and CouchDB, beside those already there', async () => {
      server.setStored(THIS_MINUTE, {
        crypto: { dogecoin: { USD: 0.1 } },
        fiat: {}
      })
      server.setStored(TODAY, { crypto: {}, fiat: { JPY: { USD: 0.0066 } } })
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
      server.replies.currencyconverter = currencyconverter({ EUR: 1.08 })
      const expected = { crypto: [60000], fiat: [1.08] }
      assert.deepEqual(await getRates([BTC], ['EUR']), expected)
      await server.settle()

      assert.deepEqual(redisHash(`rates_data:${THIS_MINUTE}:crypto`), {
        bitcoin: '60000'
      })
      assert.deepEqual(redisHash(`rates_data:${TODAY}:fiat`), { EUR: '1.08' })
      assert.deepEqual(server.getStored(THIS_MINUTE).crypto, {
        bitcoin: { USD: 60000 },
        dogecoin: { USD: 0.1 }
      })
      assert.deepEqual(server.getStored(TODAY).fiat, {
        EUR: { USD: 1.08 },
        JPY: { USD: 0.0066 }
      })

      // No provider is asked twice, even when Redis has lost its data:
      server.calls.length = 0
      assert.deepEqual(await getRates([BTC], ['EUR']), expected)
      server.redis.clear()
      assert.deepEqual(await getRates([BTC], ['EUR']), expected)
      assert.lengthOf(server.calls, 0)
      await server.settle()
      assert.deepEqual(redisHash(`rates_data:${THIS_MINUTE}:crypto`), {
        bitcoin: '60000'
      })
      assert.deepEqual(redisHash(`rates_data:${TODAY}:fiat`), { EUR: '1.08' })
    })

    it('saves a token apart from its chain', async () => {
      server.replies.coinmarketcap = coinmarketcap({
        [CMC.ETH]: 2500,
        [CMC.USDC]: 0.9998
      })
      const usdc = { pluginId: 'ethereum', tokenId: USDC }
      await getRates([ETH, usdc])
      await server.settle()
      const key = `ethereum_${USDC}`
      assert.deepEqual(redisHash(`rates_data:${THIS_MINUTE}:crypto`), {
        ethereum: '2500',
        [key]: '0.9998'
      })
      assert.deepEqual(server.getStored(THIS_MINUTE).crypto, {
        ethereum: { USD: 2500 },
        [key]: { USD: 0.9998 }
      })

      server.replies.coinmarketcap = undefined
      server.redis.clear()
      assert.deepEqual((await getRates([ETH, usdc])).crypto, [2500, 0.9998])
    })

    it('saves a past price under its five minutes, for every time in them', async () => {
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 50000 })
      await getRates([BTC], [], { isoDate: '2026-10-01T10:07:30.000Z' })
      await server.settle()
      const bucket = '2026-10-01T10:05:00.000Z'
      const saved = { bitcoin: { USD: 50000 } }
      assert.deepEqual(server.getStored(bucket).crypto, saved)
      assert.deepEqual(redisHash(`rates_data:${bucket}:crypto`), {
        bitcoin: '50000'
      })

      server.calls.length = 0
      const isoDate = '2026-10-01T10:09:59.000Z'
      assert.deepEqual((await getRates([BTC], [], { isoDate })).crypto, [50000])
      assert.lengthOf(server.calls, 0)
    })
  })

  describe('requests', () => {
    it('lets nothing connect to another machine', async () => {
      const error = await fetch('http://192.0.2.1/').catch(error => error)
      assert.instanceOf(error, Error)
      assert.deepEqual(server.problems, ['connection to 192.0.2.1'])
      server.problems.length = 0
    })

    it('refuses a bad body, more than 100 assets and more than 256 fiats', async () => {
      const fiat = Array.from({ length: 257 }, () => ({ fiatCode: 'EUR' }))
      const crypto = Array.from({ length: 101 }, () => ({ asset: BTC }))
      const bodies: Record<string, object> = {
        'no target fiat': { crypto: [], fiat: [] },
        'no plugin id': {
          targetFiat: 'USD',
          crypto: [{ asset: {} }],
          fiat: []
        },
        'too many assets': { targetFiat: 'USD', crypto, fiat: [] },
        'too many fiats': { targetFiat: 'USD', crypto: [], fiat }
      }
      for (const [name, body] of Object.entries(bodies)) {
        assert.strictEqual(
          (await server.post('/v3/rates', body)).status,
          400,
          name
        )
      }
      assert.lengthOf(server.calls, 0)
    })

    it('takes the 100 assets the app asks for at once, and 256 fiats', async () => {
      const crypto = Array.from({ length: 100 }, () => ({ asset: BTC }))
      const fiat = Array.from({ length: 256 }, () => ({ fiatCode: 'EUR' }))
      const { status } = await server.post('/v3/rates', {
        targetFiat: 'USD',
        crypto,
        fiat
      })
      assert.strictEqual(status, 200)
    })

    it('is healthy only while bitcoin has a price', async () => {
      assert.strictEqual((await server.get('/')).status, 500)
      server.replies.coinmarketcap = coinmarketcap({ [CMC.BTC]: 60000 })
      const { status, body } = await server.get('/')
      assert.strictEqual(status, 200)
      assert.strictEqual(body.crypto[0].rate, 60000)
    })
  })
})
