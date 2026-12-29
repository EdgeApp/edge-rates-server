# edge-rates-server

## Unreleased

- added: Fall back to openexchangerates for current fiat rates that currencyconverter does not return, when `providers.openExchangeRates.apiKey` is set
- added: A `fixedRates` server config for test environments. `/v3/rates`, `/v2/exchangeRate` and `/v2/exchangeRates` answer from a USD-anchored config (a default USD price for every crypto asset, plus per-asset and per-fiat overrides) and from stored history, falling back to the config, and touch no provider, Redis tier or leaderboard. The coinrank routes still read Redis, so a test stack that calls them seeds Redis and points `ratesServerAddress` at this server. The server refuses an invalid config at startup, naming the field.
- added: Arc exchange rate support
- added: Add script to wipe out provider rates from docs
- added: Robinhood Chain exchange rate support
- changed: Ask Coinstore for the LLD price only after coinmarketcap and coingecko, since its last trade can be days old
- changed: Ask currencyconverter for each currency's past dates in ranged requests of one currency pair each instead of one request per date, asking again for each date a range request failed on or left out
- changed: Timestamp the pm2 logs
- fixed: Keep the Slack webhook URL out of the logs when a Slack post fails
- fixed: Ignore zero prices from coingecko and coinmarketcap, and coingecko prices more than 30 days old, so the next provider is asked instead
- fixed: Read the LLD price from Coinstore's latest LLD trade, since Coinstore removed the single-symbol price URL
- fixed: Keep the currencyconverter rates that did arrive when one of its requests fails, rather than discarding every rate it fetched for that lookup
- fixed: Check only bitcoin in the heartbeat, so a fiat provider outage cannot fail every instance's health check and leave the load balancers with no upstream
- fixed: Time out currencyconverter requests after three seconds, so a hung request cannot stall fiat lookups
- fixed: Upgrade to edge-server-tools v0.2.25, so a synced document whose first sync fails, such as while CouchDB restarts, loads on a later retry instead of repeating the first error until the process restarts
- fixed: Fall back to the bundled currency code map when the v2 currency code map has not synced from CouchDB, instead of answering every v2 rate with null and a 200 status
- fixed: Alert on Slack when the v2 currency code map has never synced, while keeping the heartbeat healthy so a CouchDB outage does not pull every instance from the load balancer
- fixed: Retry synced documents that fail their initial load on a five second to five minute backoff, rather than waiting for the 30 minute refresh interval
- fixed: Log the reason each synced document fails to load during bootstrap
- fixed: Restart the `rates_settings` changes feed when nano stops retrying it, and stop reporting a failed watcher when only its initial sync failed
- fixed: Seed the `v2CurrencyCodeMap` document in the shape its cleaner expects, so running the database setup no longer overwrites it with a document that reads as an empty map

## 3.1.0 (2025-10-25)

- added: v2 api wrapper around v3 endpoints

## 3.0.0

- added: New v3 api

## 2.0.0

- added: Foolproof deployment scripts with yarn commands for consistent PM2 operations
- fixed: Eliminated Redis race condition causing intermittent empty responses from Redis-dependent endpoints
- fixed: Implemented atomic Redis updates using temporary keys and rename operations
- fixed: Added environment variable guard to prevent multi-instance sync conflicts
- fixed: Configured PM2 for single instance deployment to prevent process conflicts
- fixed: Non-USD coinrank rate requests were intermittently returning USD results
- fixed: `coinrank?fiatCode=iso:[fiatCode]` was not calculating fiat exchange rates for all relevant fields

## 0.2.0 (2024-04-16)

- added: Run engines at configurable intervals and minute offset
