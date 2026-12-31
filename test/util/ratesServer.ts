import { assert } from 'chai'
import express from 'express'
import type { Server } from 'http'
import { after, afterEach, before, beforeEach } from 'mocha'
import { type AddressInfo, createServer as createTcpServer, Socket } from 'net'
import path from 'path'

/** When each test starts, twenty seconds into a minute. */
export const NOW = new Date('2026-11-05T12:00:20.000Z')

/** The minute that a request without a date is answered for. */
export const THIS_MINUTE = '2026-11-05T12:00:00.000Z'
export const TODAY = '2026-11-05T00:00:00.000Z'

export const USDC = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'

export type Provider =
  | 'coingecko'
  | 'coinmarketcap'
  | 'coinstore'
  | 'currencyconverter'
  | 'midgard'
  | 'openexchangerates'

export interface ProviderCall {
  provider: Provider
  path: string
  query: Record<string, string>
  headers: Record<string, unknown>
}

export type Reply = (
  call: ProviderCall
) => { status?: number; body: unknown } | 'hang'

interface CouchDoc {
  _id: string
  _rev: string
  [key: string]: unknown
}

export interface RatesServer {
  /** Every request the providers got since the last `reset`. */
  calls: ProviderCall[]

  /** What each provider answers. One without a reply answers 500. */
  replies: Partial<Record<Provider, Reply>>

  /** Redis: strings and hashes by key. */
  redis: Map<string, string | Map<string, string>>

  /** Every `rates_data` document. */
  stored: Map<string, any>

  /** Reads and writes one `rates_data` document. */
  getStored: (id: string) => any
  setStored: (id: string, doc: object) => void

  get: (path: string) => Promise<{ status: number; body: any }>
  post: (path: string, body: unknown) => Promise<{ status: number; body: any }>

  /**
   * What the server did that it never should: a connection to another
   * machine, or a call the fakes do not know. It catches such errors itself,
   * so every test ends by checking that this is empty.
   */
  problems: string[]

  /** Waits for the saves that follow an answer. */
  settle: () => Promise<void>

  /**
   * Ends requests that hang, waits for the server to finish, and empties
   * everything but `problems`.
   */
  reset: () => Promise<void>
}

const SRC = path.join(__dirname, '../../src') + path.sep

const RealDate = Date

let testStart = 0

/** `Date` as if each test started at `NOW`. */
class TestDate extends RealDate {
  constructor(...args: any[]) {
    if (args.length === 0) super(TestDate.now())
    else super(...(args as [number]))
  }

  static now(): number {
    return Math.floor(NOW.getTime() + performance.now() - testStart)
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    return Object.prototype.toString.call(value) === '[object Date]'
  }
}

const snooze = async (ms: number): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, ms))
}

/** Refuses connections to other machines. Returns how to allow them again. */
const guardNetwork = (problems: string[]): (() => void) => {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const { connect } = Socket.prototype
  Socket.prototype.connect = function (this: Socket, ...args: any[]) {
    // Node passes its own calls on as `[options, callback]`:
    const [first, second] = Array.isArray(args[0]) ? args[0] : args
    const host =
      typeof first === 'object'
        ? first.host ?? 'localhost'
        : typeof second === 'string'
        ? second
        : 'localhost'
    if (!/^(localhost|127\.0\.0\.1|::1)$/.test(host)) {
      problems.push(`connection to ${host}`)
      this.destroy(new Error(`The tests may not connect to ${host}`))
      return this
    }
    return connect.apply(this, args as any)
  } as typeof connect
  return () => {
    Socket.prototype.connect = connect
  }
}

// Redis ---------------------------------------------------------------------

const makeFakeRedis = (
  data: RatesServer['redis'],
  problems: string[]
): object => {
  const hash = (key: string): Map<string, string> => {
    const value = data.get(key) ?? new Map<string, string>()
    if (typeof value === 'string') throw new Error(`${key} is not a hash`)
    return value
  }
  const commands: Record<string, unknown> = {
    on: () => {},
    connect: async () => {},
    get: async (key: string) => data.get(key) ?? null,
    set: async (key: string, value: string, opts: { NX?: boolean } = {}) => {
      if (opts.NX === true && data.has(key)) return null
      data.set(key, String(value))
      return 'OK'
    },
    hSet: async (key: string, values: object) => {
      const saved = hash(key)
      for (const [field, value] of Object.entries(values)) {
        saved.set(field, String(value))
      }
      data.set(key, saved)
    },
    hmGet: async (key: string, fields: string[]) =>
      fields.map(field => hash(key).get(field) ?? null),
    hGetAll: async (key: string) => Object.fromEntries(hash(key)),
    // The leaderboard, which no test reads:
    multi: () => ({ zIncrBy: () => {}, exec: async () => [] })
  }
  return new Proxy(commands, {
    get: (target, name: string) =>
      target[name] ??
      (() => {
        problems.push(`Redis ${name}`)
        throw new Error(`The fake Redis has no ${name}`)
      })
  })
}

// CouchDB -------------------------------------------------------------------

class FakeCouch {
  databases: Record<string, Map<string, CouchDoc>> = {
    rates_data: new Map(),
    rates_settings: new Map()
  }

  problems: string[]
  revision = 0
  /** Requests being answered, and those there have been. */
  open = 0
  total = 0

  constructor(problems: string[]) {
    this.problems = problems
  }

  put(db: string, id: string, doc: object): string {
    const _rev = `${++this.revision}-test`
    // Through JSON, as over the network:
    this.databases[db].set(
      id,
      JSON.parse(JSON.stringify({ ...doc, _id: id, _rev }))
    )
    return _rev
  }

  save(db: string, doc: any): object {
    const { _id: id, _rev } = doc
    if (this.databases[db].get(id)?._rev !== _rev) {
      return { id, error: 'conflict', reason: 'Document update conflict.' }
    }
    return { ok: true, id, rev: this.put(db, id, doc) }
  }

  router(): express.Router {
    const router = express.Router()
    router.use(express.json({ limit: '5mb' }))
    // The changes feed stays open and quiet:
    router.all('/:db/_changes', () => {})
    router.use((req, res, next) => {
      ++this.open
      ++this.total
      res.on('close', () => --this.open)
      next()
    })
    // A database it does not have goes on to the last handler:
    router.param('db', (req, res, next, db) => {
      next(db in this.databases ? undefined : 'route')
    })
    router.post('/:db/_bulk_get', (req, res) => {
      const results = req.body.docs.map(({ id }: { id: string }) => {
        const ok = this.databases[req.params.db].get(id)
        const error = { id, rev: 'undefined', error: 'not_found' }
        return { id, docs: [ok != null ? { ok } : { error }] }
      })
      res.json({ results })
    })
    router.post('/:db/_bulk_docs', (req, res) => {
      res.json(req.body.docs.map((doc: any) => this.save(req.params.db, doc)))
    })
    router.post('/:db', (req, res) => {
      res.json(this.save(req.params.db, req.body))
    })
    router.get('/:db/:id', (req, res) => {
      const doc = this.databases[req.params.db].get(req.params.id)
      if (doc != null) res.json(doc)
      else res.status(404).json({ error: 'not_found', reason: 'missing' })
    })
    router.use((req, res) => {
      this.problems.push(`CouchDB ${req.method} ${req.path}`)
      res.status(501).json({ error: 'not_implemented' })
    })
    return router
  }
}

// The server ----------------------------------------------------------------

const listen = async (app: express.Express): Promise<number> => {
  const server = await new Promise<Server>(resolve => {
    const out = app.listen(0, '127.0.0.1', () => {
      resolve(out)
    })
  })
  return (server.address() as AddressInfo).port
}

const findFreePort = async (): Promise<number> => {
  const server = createTcpServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise(resolve => server.close(resolve))
  return port
}

const start = async (): Promise<RatesServer> => {
  const problems: string[] = []
  const couch = new FakeCouch(problems)
  const calls: ProviderCall[] = []
  const replies: RatesServer['replies'] = {}
  const redis: RatesServer['redis'] = new Map()

  const held: express.Response[] = []
  const pending = new Set<Promise<unknown>>()

  // CouchDB has a server of its own, since nano reads a path as a database:
  const couchApp = express()
  couchApp.use(couch.router())
  const couchUri = `http://127.0.0.1:${await listen(couchApp)}`

  const app = express()
  app.use('/:provider', (req, res) => {
    const provider = req.params.provider as Provider
    const call: ProviderCall = {
      provider,
      path: req.path,
      query: req.query as Record<string, string>,
      headers: req.headers
    }
    calls.push(call)
    const reply = replies[provider]?.(call) ?? { status: 500, body: 'down' }
    if (reply === 'hang') {
      held.push(res)
      return
    }
    const { status = 200, body } = reply
    res.status(status)
    if (typeof body === 'string') res.send(body)
    else res.json(body)
  })
  const fakes = `http://127.0.0.1:${await listen(app)}`
  const httpPort = await findFreePort()

  // Modules read their config when they load, and the other test files have
  // loaded them, so this server gets a copy of its own:
  const takeSource = (): NodeJS.Dict<NodeModule> => {
    const out: NodeJS.Dict<NodeModule> = {}
    for (const file of Object.keys(require.cache)) {
      if (!file.startsWith(SRC)) continue
      out[file] = require.cache[file]
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete require.cache[file]
    }
    return out
  }
  const redisModule = require('redis')
  const { createClient } = redisModule
  const setAside = takeSource()
  try {
    redisModule.createClient = () => makeFakeRedis(redis, problems)
    const { config } = require('../../src/config')
    const keys: Partial<Record<Provider, string>> = {
      coingecko: 'gecko-key',
      coinmarketcap: 'cmc-key',
      currencyconverter: 'cc-key',
      openexchangerates: 'oxr-key'
    }
    // Every provider, those that no test names included:
    for (const [name, provider] of Object.entries<any>(config.providers)) {
      const id = name.toLowerCase().replace(/(pro|current|historical)$/, '')
      provider.uri = `${fakes}/${id}`
      provider.apiKey = keys[id as Provider] ?? ''
    }
    config.providers.coinMarketCapHistorical.maxHistoricalMonths = 60
    Object.assign(config, {
      couchUri,
      fixedRates: undefined,
      httpHost: '127.0.0.1',
      httpPort,
      ratesServerAddress: `http://127.0.0.1:${httpPort}`,
      slackWebhookUrl: ''
    })

    // What `setupDatabases` installs:
    const { apiProviders } = require('../../src/v3/providers/allProviders')
    const {
      bundledV2CurrencyCodeMap
    } = require('../../src/v3/bundledCurrencyCodeMap')
    for (const provider of apiProviders) {
      for (const { name, templates } of provider.documents ?? []) {
        for (const [id, doc] of Object.entries<object>(templates)) {
          couch.put(name, id, doc)
        }
      }
    }
    couch.put('rates_settings', 'v2CurrencyCodeMap', {
      data: bundledV2CurrencyCodeMap
    })
    // Rates and token ids that an operator or the daily engines add:
    couch.put('rates_settings', 'constantrates', {
      testcoin: 0.25,
      liberland: 0.5
    })
    const addMapping = (doc: string, mapping: Record<string, string>): void => {
      const out: Record<string, unknown> = {
        ...couch.databases.rates_settings.get(doc)
      }
      for (const [key, id] of Object.entries(mapping)) {
        out[key] = { id, displayName: key }
      }
      couch.put('rates_settings', doc, out)
    }
    addMapping('coingecko:automated', {
      thorchainrune_tcy: 'tcy',
      [`ethereum_${USDC}`]: 'usd-coin'
    })
    addMapping('coinmarketcap:automated', {
      thorchainrune_tcy: '37223',
      [`ethereum_${USDC}`]: '3408'
    })

    require('../../src/v3/index')
  } finally {
    redisModule.createClient = createClient
    takeSource()
    Object.assign(require.cache, setAside)
  }

  const send = async (
    path: string,
    init?: RequestInit
  ): Promise<{ status: number; body: any }> => {
    const answer = (async () => {
      const response = await fetch(`http://127.0.0.1:${httpPort}${path}`, init)
      return { status: response.status, body: await response.json() }
    })()
    pending.add(answer)
    const done = (): unknown => pending.delete(answer)
    answer.then(done, done)
    return await answer
  }

  const out: RatesServer = {
    calls,
    replies,
    redis,
    stored: couch.databases.rates_data,
    getStored: id => couch.databases.rates_data.get(id),
    setStored: (id, doc) => {
      couch.put('rates_data', id, doc)
    },
    get: async path => await send(path),
    post: async (path, body) =>
      await send(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      }),
    problems,
    settle: async () => {
      // A save is a read and then a write, so look for a pause after both:
      for (let quiet = 0, seen = -1; quiet < 5; ) {
        quiet = couch.open === 0 && couch.total === seen ? quiet + 1 : 0
        seen = couch.total
        await snooze(10)
      }
    },
    reset: async () => {
      for (const provider of Object.keys(replies)) {
        replies[provider as Provider] = undefined
      }
      for (const res of held.splice(0)) res.destroy()
      // Those requests go on to the next provider, and then save:
      await Promise.allSettled([...pending])
      await out.settle()
      calls.length = 0
      redis.clear()
      couch.databases.rates_data.clear()
    }
  }

  // The server listens once its documents have loaded:
  for (let i = 0; ; ++i) {
    try {
      await send('/v2/coinrankList')
      return out
    } catch (error: unknown) {
      if (i >= 100) throw error
      await snooze(50)
    }
  }
}

let server: Promise<RatesServer> | undefined

/**
 * Gives a `describe` block the server, run from `src/v3/index.ts` as
 * production runs it, against providers, a CouchDB and a Redis that this
 * process plays. Each test starts at `NOW`, with nothing
 * stored and no provider answering. Every block shares the one server, which
 * lives until mocha exits.
 */
export const useRatesServer = (): RatesServer => {
  // Filled in before the first test:
  const out = {} as unknown as RatesServer
  let allowNetwork = (): void => {}

  before(async () => {
    server ??= start()
    Object.assign(out, await server)
    allowNetwork = guardNetwork(out.problems)
  })
  beforeEach(() => {
    testStart = performance.now()
    globalThis.Date = TestDate as DateConstructor
  })
  afterEach(async () => {
    // Saves run after the answer, so this looks once they are done:
    await out.reset()
    assert.deepEqual(out.problems.splice(0), [])
  })
  after(() => {
    globalThis.Date = RealDate
    allowNetwork()
  })
  return out
}
