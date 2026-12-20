import { makeConfig } from 'cleaner-config'
import {
  asArray,
  asEither,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  type Cleaner,
  type ObjectCleaner
} from 'cleaners'

// Customization:

const {
  COUCH_HOSTNAME = 'localhost',
  COUCH_PASSWORD = 'password',
  INFO_SERVER_ADDRESS = 'info1.edge.app',
  INFO_SERVER_API_KEY = '',
  RATES_SERVER_ADDRESS = 'http://127.0.0.1:8087',
  CURRENCY_CONVERTER_API_KEY = '',
  COIN_GECKO_API_KEY = '',
  COIN_MARKET_CAP_API_KEY = '',
  COIN_MARKET_CAP_HISTORICAL_API_KEY = '',
  COIN_MARKET_CAP_HISTORICAL_MAX_MONTHS = '60',
  SLACK_WEBHOOK_URL = '',
  OPEN_EXCHANGE_RATES_API_KEY = '',
  DEFAULT_FIAT = 'iso:USD'
} = process.env

const providerDefaults = {
  coincap: {
    uri: 'https://api.coincap.io'
  },
  currencyConverter: {
    uri: 'https://api.currconv.com',
    apiKey: CURRENCY_CONVERTER_API_KEY
  },
  coinMarketCapCurrent: {
    uri: 'https://pro-api.coinmarketcap.com',
    apiKey: COIN_MARKET_CAP_API_KEY
  },
  coinMarketCapHistorical: {
    uri: 'https://pro-api.coinmarketcap.com',
    apiKey: COIN_MARKET_CAP_HISTORICAL_API_KEY,
    maxHistoricalMonths: Number(COIN_MARKET_CAP_HISTORICAL_MAX_MONTHS)
  },
  openExchangeRates: {
    uri: 'https://openexchangerates.org',
    apiKey: OPEN_EXCHANGE_RATES_API_KEY
  },
  coinstore: {
    uri: 'https://api.coinstore.com'
  },
  coingecko: {
    uri: 'https://api.coingecko.com'
  },
  coingeckopro: {
    uri: 'https://pro-api.coingecko.com',
    apiKey: COIN_GECKO_API_KEY
  },
  compound: {
    uri: 'https://api.compound.finance'
  },
  wazirx: {
    uri: 'https://api.wazirx.com'
  },
  midgard: {
    uri: 'https://midgard.ninerealms.com'
  },
  coinmonitor: {
    uri: 'http://ar.coinmonitor.info'
  }
}

// Fixed rates:

/**
 * Wraps an object cleaner so it refuses any key its shape does not declare,
 * naming the key, where `asObject` alone would drop it. A misspelled key in
 * the fixed-rates config then refuses startup instead of changing what the
 * config means.
 */
const asExactObject = <T extends object>(
  cleaner: ObjectCleaner<T>
): Cleaner<T> => {
  const known = new Set(Object.keys(cleaner.shape))
  return raw => {
    const clean = cleaner(raw)
    for (const key of Object.keys(raw)) {
      if (!known.has(key)) {
        throw new TypeError(`Unknown key ${JSON.stringify(key)}`)
      }
    }
    return clean
  }
}

/**
 * One fixed-rates override. A crypto override names `pluginId` (and
 * `tokenId`) and gives USD per one unit of that asset. A fiat override names
 * `fiatCurrency` and gives units of that fiat per one USD. Both kinds share one
 * shape here so `checkFixedRates` can name an override that has both keys, or
 * neither, rather than the cleaner silently dropping one of them.
 */
const asFixedRateOverride = asExactObject(
  asObject({
    rate: asNumber,
    pluginId: asOptional(asString),
    tokenId: asOptional(asEither(asString, asNull)),
    fiatCurrency: asOptional(asString)
  })
)

export interface FixedRateOverride {
  rate: number
  pluginId?: string
  tokenId?: string | null
  fiatCurrency?: string
}

export interface FixedRates {
  /** The USD price of one unit of every crypto asset with no override */
  default: number
  overrides: FixedRateOverride[]
}

export const asFixedRates: Cleaner<FixedRates> = asExactObject(
  asObject({
    default: asNumber,
    overrides: asOptional(asArray(asFixedRateOverride), [])
  })
)

// Config:

export const asConfig = asObject({
  couchUri: asOptional(
    asString,
    `http://admin:${COUCH_PASSWORD}@${COUCH_HOSTNAME}:5984`
  ),
  httpPort: asOptional(asNumber, 8008),
  httpHost: asOptional(asString, '127.0.0.1'),
  infoServerAddress: asOptional(asString, INFO_SERVER_ADDRESS),
  infoServerApiKey: asOptional(asString, INFO_SERVER_API_KEY),
  bridgeCurrencies: asOptional(asArray(asString), ['iso:USD', 'BTC', 'USDT']),
  cryptoCurrencyCodes: asOptional(asArray(asString), [
    'BTC',
    'ETH',
    'USDT',
    'XRP',
    'DOT',
    'ADA',
    'LINK',
    'LTC',
    'BNB',
    'BCH',
    'XLM',
    'DOGE',
    'USDC',
    'UNI',
    'AAVE',
    'WBTC',
    'BSV',
    'EOS',
    'XMR',
    'XEM',
    'TRX',
    'SNX',
    'XTZ',
    'COMP',
    'THETA',
    'MKR',
    'SUSHI',
    'ATOM',
    'UMA',
    'VET'
  ]),
  fiatCurrencyCodes: asOptional(asArray(asString), [
    'iso:EUR',
    'iso:CNY',
    'iso:JPY',
    'iso:GBP'
  ]),
  ratesServerAddress: asOptional(asString, RATES_SERVER_ADDRESS),
  slackWebhookUrl: asOptional(asString, SLACK_WEBHOOK_URL),
  providers: asMaybe(
    asObject({
      coincap: asMaybe(
        asObject({
          uri: asString
        }),
        providerDefaults.coincap
      ),
      currencyConverter: asMaybe(
        asObject({
          uri: asString,
          apiKey: asString
        }),
        providerDefaults.currencyConverter
      ),
      coinMarketCapCurrent: asMaybe(
        asObject({
          uri: asString,
          apiKey: asString
        }),
        providerDefaults.coinMarketCapCurrent
      ),
      coinMarketCapHistorical: asMaybe(
        asObject({
          uri: asString,
          apiKey: asString,
          maxHistoricalMonths: asOptional(asNumber, 60)
        }),
        providerDefaults.coinMarketCapHistorical
      ),
      openExchangeRates: asMaybe(
        asObject({
          uri: asString,
          apiKey: asString
        }),
        providerDefaults.openExchangeRates
      ),
      coinstore: asMaybe(
        asObject({
          uri: asString
        }),
        providerDefaults.coinstore
      ),
      coingecko: asMaybe(
        asObject({
          uri: asString
        }),
        providerDefaults.coingecko
      ),
      coingeckopro: asMaybe(
        asObject({
          uri: asString,
          apiKey: asString
        }),
        providerDefaults.coingeckopro
      ),
      compound: asMaybe(
        asObject({
          uri: asString
        }),
        providerDefaults.compound
      ),
      wazirx: asMaybe(
        asObject({
          uri: asString
        }),
        providerDefaults.wazirx
      ),
      midgard: asMaybe(
        asObject({
          uri: asString
        }),
        providerDefaults.midgard
      ),
      coinmonitor: asMaybe(
        asObject({
          uri: asString
        }),
        providerDefaults.coinmonitor
      )
    }),
    providerDefaults
  ),
  preferredCryptoFiatPairs: asOptional(asArray(asString), [
    'BTC_iso:ARS',
    'BTC_iso:INR'
  ]),
  defaultFiatCode: asOptional(asString, DEFAULT_FIAT),

  /**
   * Run the engine every n seconds after the hour
   * and every n seconds of the hour
   * */
  coinrankIntervalSeconds: asOptional(asNumber, 120),
  ratesIntervalSeconds: asOptional(asNumber, 60),

  /** Offset the running of engine by n seconds */
  coinrankOffsetSeconds: asOptional(asNumber, 0),
  ratesOffsetSeconds: asOptional(asNumber, 0),

  ratesLookbackLimit: asOptional(asNumber, 604800000),

  /**
   * Answer every rate from this config and the stored `rates_data` history
   * instead of the providers. See README "Fixed rates".
   */
  fixedRates: asOptional(asFixedRates)
})

export const config = makeConfig(asConfig, 'serverConfig.json')
