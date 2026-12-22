# edge-rates-server

> A REST API for retrieving and storing historical crypto and fiat exchange rates.

#### Installation

Install Yarn

    https://linuxize.com/post/how-to-install-yarn-on-ubuntu-18-04/

Install Node

    curl -sL https://deb.nodesource.com/setup_10.x -o nodesource_setup.sh
    sudo bash nodesource_setup.sh

Install and run CouchDB v3.1 (use apt install process for Ubuntu 18.04)

    https://docs.couchdb.org/en/3.1.0/install/index.html

Install and start Redis

    https://redis.io/docs/getting-started/installation/install-redis-on-linux/#install-on-ubuntu

    redis-server

Install pm2 globally

    npm install pm2 -g

Install pm2 log rotation (note: the command is pm2 instead of npm)

    pm2 install pm2-logrotate

Run Yarn

    yarn && yarn prepare

#### Running Source

    yarn start
    yarn startEngines

#### Launch API server and rates engine for production

    pm2 start pm2.json

#### Restart, stop, delete service

Control pm2

    pm2 stop     <ratesServer|ratesEngine|'all'>
    pm2 restart  <ratesServer|ratesEngine|'all'>
    pm2 delete   <ratesServer|ratesEngine|'all'>

Launch pm2 on restart

    pm2 startup
    pm2 save

#### Monitor logs and status

    pm2 monit
    pm2 logs <ratesServer|ratesEngine|'all'>

### Fixed rates

For test environments, the v3 server (`yarn startV3`) can answer every rate from
`serverConfig.json` instead of the rate providers:

```json
{
  "fixedRates": {
    "default": 10000,
    "overrides": [
      { "rate": 60000, "pluginId": "bitcoin", "tokenId": null },
      { "rate": 0.9, "fiatCurrency": "iso:EUR" }
    ]
  }
}
```

Everything is anchored on USD:

- `default` is the USD price of one unit of every crypto asset.
- A crypto override (`pluginId`, and `tokenId`, which defaults to `null`) gives
  the USD price of one unit of that asset only. It applies to the canonical asset,
  after the cross-chain mappings.
- A fiat override (`fiatCurrency`, as `iso:` plus three capital letters) gives
  the units of that fiat per one USD. Any other fiat is 1:1 with USD.

Every pair derives from these values:

- crypto to fiat X = USD price of the asset × units of X per USD
- fiat A to fiat B = units of B per USD ÷ units of A per USD
- crypto A to crypto B = USD price of A ÷ USD price of B

So the example gives $60,000 and €54,000 per BTC, €9,000 per ETH, and 0.9 EUR per
USD. `/v3/rates` answers from these, and the v2 rate routes (`/v2/exchangeRate`
and `/v2/exchangeRates`) answer through it. The coinrank routes do not; see below.

These are the current rates. Each leg of a requested rate is current or
historical on its own: a crypto price is current when its date is at most one
minute old (`isCurrent`), and a fiat rate when its date is at most 24 hours old
(`isCurrentFiat`). A crypto-to-fiat rate has both legs, so one request can mix
them. For example, with a row seeded at the latest midnight UTC holding
`fiat.EUR.USD`, a request for BTC in EUR dated ten minutes ago reads the BTC price
from history (it is over a minute old), but takes the EUR rate from the config,
not from that row (it is under 24 hours old). A stored row is read only for a leg
past its limit.

Historical rates come from the `rates_data`
database, in the documents the couch provider reads (keyed for crypto by the
1-minute bucket for a date under five minutes old and the 5-minute bucket
otherwise, and for fiat by midnight UTC). A document holds `crypto[<key>].USD`,
the USD price of one unit, where the key is the bare `pluginId` for a native asset
(`crypto.bitcoin.USD`) and `<pluginId>_<tokenId>` for a token
(`crypto.ethereum_a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.USD`); a native asset
stored as `bitcoin_null` is never matched. It also holds `fiat[<code>].USD`, which
is USD per one unit of the fiat (`fiat.EUR.USD`). Each value missing
from the date's document falls back to the config on its own. A row may hold only
one of the two sections, and a value that is not a positive number is ignored (the
server logs the row's id for a section or value it cannot read).

In this mode the rate routes (`/v3/rates`, `/v2/exchangeRate` and
`/v2/exchangeRates`) use no provider, Redis tier or leaderboard, and
`yarn startV3Engines` prints `fixed rates: no engines run` and stays up, idle, so a
process manager such as pm2 shows it running rather than restarting it. A v2 code
that the server cannot price without fixed rates (a crypto code missing from the v2
currency code map, or a fiat that is neither a currency code the runtime knows nor
one of the edgerates engine's fiats) still answers `No rate found`; `/v3/rates`
prices every asset and fiat it is asked for.
If `rates_data` cannot be read, historical values fall back to the config. The server
refuses to start on an invalid `fixedRates`, naming the field, and that includes a
key it does not know (in `fixedRates` itself or in an override) and a `tokenId`,
even `null`, on a fiat override.

The coinrank routes (`/v2/coinrank`, `/v2/coinrankAsset` and `/v2/coinrankList`)
are the exception: they ignore `fixedRates` and still read Redis, which the idle
engines never fill. With an empty Redis, `/v2/coinrank` and `/v2/coinrankAsset`
answer 400 and `/v2/coinrankList` is empty. A test stack that calls them must seed
Redis (the `coinrank_iso:USD` markets, and the `coingeckoassets` hash for the list) and
point `ratesServerAddress` at this server (for example
`http://127.0.0.1:<httpPort>`, not the default port 8087), because a non-USD
coinrank request converts the USD markets through `/v2/exchangeRate` at that
address.

### Terminate SSL using Caddy

Please see our [Caddy setup documentation](./docs/caddySetup.md) for details.
