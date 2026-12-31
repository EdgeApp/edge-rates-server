import type { Reply } from './ratesServer'

// Provider replies, cut down to the fields that matter, with the prices to put
// in by the provider's own ids. CoinGecko and Coinstore are as recorded on
// 2026-12-31. The others need a key or did not answer that day, so they follow
// the providers' documentation:
// - https://coinmarketcap.com/api/documentation/v1/
// - https://www.currencyconverterapi.com/docs
// - https://docs.openexchangerates.org/reference/latest-json
// - https://midgard.ninerealms.com/v2/doc

type Prices = Record<string, number | null>

const pick = (prices: Prices, ids: string): Array<[string, number | null]> =>
  ids
    .split(',')
    .filter(id => id in prices)
    .map(id => [id, prices[id]])

/** Leaves out ids it does not know, if `skip_invalid` asks for that. */
export const coinmarketcap =
  (prices: Prices): Reply =>
  ({ path, query }) => {
    const isKnown = query.id.split(',').every(id => id in prices)
    if (query.skip_invalid !== 'true' && !isKnown) {
      const error_message = 'Invalid value for "id"'
      return {
        status: 400,
        body: { status: { error_code: 400, error_message } }
      }
    }
    const data: Record<string, unknown> = {}
    for (const [id, price] of pick(prices, query.id)) {
      if (path === '/v2/cryptocurrency/quotes/latest') {
        const last_updated = '2026-11-05T11:59:00.000Z'
        data[id] = { id: Number(id), quote: { USD: { price, last_updated } } }
      } else if (path === '/v2/cryptocurrency/quotes/historical') {
        const timestamp = query.time_start
        const quote = { USD: { price, timestamp } }
        data[id] = { id: Number(id), quotes: [{ timestamp, quote }] }
      }
    }
    const status = { error_code: 0, error_message: null }
    // A past price of one coin alone does not come under its id:
    if (path.endsWith('/historical') && !query.id.includes(',')) {
      return { body: { status, data: data[query.id] ?? {} } }
    }
    return { body: { status, data } }
  }

export const coingecko =
  (prices: Prices, last_updated_at: number = 1793879940): Reply =>
  ({ path, query }) => {
    const [, id] = /^\/api\/v3\/coins\/(.+)\/history$/.exec(path) ?? []
    if (id != null) {
      if (!(id in prices)) return { status: 404, body: { error: 'not found' } }
      const market_data = { current_price: { eur: 1, usd: prices[id] } }
      return { body: { id, market_data } }
    }
    const body: Record<string, unknown> = {}
    for (const [id, usd] of pick(prices, query.ids ?? '')) {
      body[id] =
        query.include_last_updated_at === 'true'
          ? { usd, last_updated_at }
          : { usd }
    }
    return { body }
  }

export const coinstore =
  (price: string): Reply =>
  () => ({
    body: { code: 0, data: [{ symbol: 'LLDUSDT', takerSide: 'SELL', price }] }
  })

export const midgard =
  (assetPriceUSD: string): Reply =>
  () => ({
    body: { asset: 'THOR.TCY', assetPriceUSD, status: 'available' }
  })

const DAY = 24 * 60 * 60 * 1000

/**
 * Dollars per unit of each fiat, for today or for every day asked for. A fiat
 * can have one rate for all days, or one for each.
 */
export const currencyconverter =
  (prices: Record<string, number | Record<string, number>>): Reply =>
  ({ query }) => {
    const { date = '2026-11-05', endDate = date } = query
    const body: Record<string, unknown> = {}
    for (const pair of query.q.split(',')) {
      const price = prices[pair.replace(/_USD$/, '')]
      if (price == null) continue
      const byDay: Record<string, number> = {}
      for (let at = Date.parse(date); at <= Date.parse(endDate); at += DAY) {
        const day = new Date(at).toISOString().slice(0, 10)
        byDay[day] = typeof price === 'number' ? price : price[day]
      }
      body[pair] = query.date == null ? byDay[date] : byDay
    }
    if (query.compact !== 'ultra') {
      return { body: { query: { count: 1 }, results: body } }
    }
    return { body }
  }

/** Units of each fiat per dollar. */
export const openexchangerates =
  (rates: Record<string, number>): Reply =>
  () => ({ body: { base: 'USD', timestamp: 1793880000, rates } })
