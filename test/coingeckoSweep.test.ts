import { assert } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'

import {
  coingeckoSyncedDocuments,
  sweepTokenMappings
} from '../src/v3/providers/coingecko/coingecko'
import type { CrossChainMapping } from '../src/v3/types'

const originalFetch = global.fetch
const originalError = console.error

const usdc = {
  id: 'usd-coin',
  symbol: 'usdc',
  name: 'USDC',
  platforms: {
    base: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    ethereum: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
  }
}
const usdt = {
  id: 'tether',
  symbol: 'usdt',
  name: 'Tether',
  platforms: {
    ethereum: '0xdac17f958d2ee523a2206206994597c13d831ec7'
  }
}
const usdcKey = 'ethereum_a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const baseKey = 'base_833589fcd6edb6e08f4c7c32d4f71b54bda02913'

const evmAddress = '0x00000000000000000000000000000000000000AA'
const evmKey = 'hyperevm_00000000000000000000000000000000000000aa'
const coreKey = 'hypercore_01'
const linked = {
  id: 'linked',
  symbol: 'link',
  name: 'Linked',
  platforms: { hyperevm: evmAddress }
}
const makeSpotMeta = (address: unknown): Response =>
  new Response(
    JSON.stringify({
      tokens: [{ name: 'LINK', tokenId: '0x01', evmContract: { address } }]
    })
  )

const makeMapping = (
  sourceChain: string,
  tokenId: string
): CrossChainMapping[string] => ({
  sourceChain,
  destChain: 'ethereum',
  currencyCode: 'TEST',
  tokenId
})

describe('sweepTokenMappings', () => {
  let coins: unknown
  let coinList: () => Promise<Response>
  let stalledDocument: string | undefined
  let spotMeta: () => Promise<Response>
  let documents: Record<string, object>
  let errors: string[]
  let inserted: string[]
  let rev = 0

  const db = {
    get: async (id: string): Promise<unknown> => {
      if (id === stalledDocument) await new Promise(() => {})
      return {
        _id: id,
        ...documents[id],
        // A synced document ignores a rev it has already seen:
        _rev: String(++rev)
      }
    },
    insert: async (doc: any): Promise<unknown> => {
      inserted.push(doc._id)
      documents[doc._id] = doc
      return { ok: true, rev: String(++rev) }
    }
  }
  const sweep = async (timeoutMs?: number): Promise<CrossChainMapping> => {
    for (const doc of coingeckoSyncedDocuments) await doc.sync(db as any)
    inserted = []
    await sweepTokenMappings(db, timeoutMs)
    const { _id, _rev, ...mappings } = documents['crosschain:automated'] as any
    return mappings
  }

  beforeEach(() => {
    coins = [usdc, usdt]
    coinList = async () => new Response(JSON.stringify(coins))
    stalledDocument = undefined
    spotMeta = async () => makeSpotMeta(evmAddress)
    documents = {}
    errors = []
    inserted = []
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }
    global.fetch = async input => {
      const { url } = new Request(input)
      if (url.includes('/coins/list')) {
        return await coinList()
      }
      if (url === 'https://api.hyperliquid.xyz/info') return await spotMeta()
      return new Response('unknown url', { status: 404 })
    }
  })
  afterEach(() => {
    global.fetch = originalFetch
    console.error = originalError
  })

  it('should store the mappings and drop delisted ones', async () => {
    documents['crosschain:automated'] = {
      base_delisted: makeMapping('base', usdcKey.replace('ethereum_', ''))
    }
    documents['coingecko:automated'] = {
      [usdcKey]: { id: 'usd-coin', displayName: 'USDC' }
    }
    assert.deepEqual(Object.keys(await sweep()), [baseKey])
    assert.property(documents['coingecko:automated'], usdcKey)
  })

  it('should keep the entries of any coin that an unreadable id could be', async () => {
    documents['crosschain:automated'] = {
      base_unlisted: makeMapping('base', 'unlisted'),
      base_moved: makeMapping('base', usdcKey.replace('ethereum_', ''))
    }
    documents['coingecko:automated'] = {
      [usdcKey]: { id: 'usd-coin', displayName: 'USDC' },
      ethereum_unlisted: { id: 'unlisted', displayName: 'Unlisted' }
    }
    coins = [usdc, usdt, { ...usdt, id: 5 }]
    // The list still has USDC, so its old address is gone for good:
    assert.sameMembers(Object.keys(await sweep()), ['base_unlisted', baseKey])

    coins = [usdc, usdt]
    assert.deepEqual(Object.keys(await sweep()), [baseKey])
  })

  it('should keep only the entries of a coin it could not read', async () => {
    documents['crosschain:automated'] = {
      base_kept: makeMapping('base', 'reshaped'),
      base_delisted: makeMapping('base', 'delisted')
    }
    documents['coingecko:automated'] = {
      ethereum_reshaped: { id: 'reshaped', displayName: 'Reshaped' },
      ethereum_delisted: { id: 'delisted', displayName: 'Delisted' }
    }
    coins = [
      usdc,
      usdt,
      { id: 'reshaped', symbol: 'r', name: 'R', platforms: { base: 5 } }
    ]
    assert.sameMembers(Object.keys(await sweep()), ['base_kept', baseKey])
    assert.include(errors, 'coingecko sweep skipped 1 of 3 coins')
  })

  it('should keep the HyperCore entries when the link step fails', async () => {
    const failures = [
      async () =>
        // An error can carry a body that parses:
        new Response(JSON.stringify({ tokens: [{}] }) + 'x'.repeat(9999), {
          status: 502
        }),
      async () => new Response(JSON.stringify({ tokens: [] })),
      async () => new Response('{}'),
      async () => makeSpotMeta(5)
    ]
    for (const failure of failures) {
      errors = []
      spotMeta = failure
      documents['crosschain:automated'] = {
        hypercore_old: makeMapping('hypercore', 'old'),
        base_delisted: makeMapping('base', 'old')
      }
      assert.sameMembers(Object.keys(await sweep()), ['hypercore_old', baseKey])
      assert.strictEqual(errors.length, 1)
      assert.isBelow(errors[0].length, 400)
    }

    spotMeta = failures[0]
    errors = []
    await sweep()
    assert.include(errors[0], 'hyperliquid failed to fetch: 502')

    // A good reply drops the old entries again:
    spotMeta = async () => makeSpotMeta(evmAddress)
    assert.deepEqual(Object.keys(await sweep()), [baseKey])
  })

  it('should link to the asset the stored documents price', async () => {
    coins = [usdc, usdt, linked]
    assert.strictEqual((await sweep())[coreKey].destChain, 'hyperevm')

    // An override moves both chains:
    documents.crosschain = { [evmKey]: makeMapping('hyperevm', 'override') }
    assert.deepInclude((await sweep())[coreKey], {
      destChain: 'ethereum',
      tokenId: 'override'
    })

    // CoinGecko does not list it, but the manual document does:
    coins = [usdc, usdt]
    documents.crosschain = {}
    assert.notProperty(await sweep(), coreKey)
    documents.coingecko = { [evmKey]: { id: 'manual', displayName: 'Manual' } }
    assert.strictEqual((await sweep())[coreKey].destChain, 'hyperevm')
  })

  it('should not link a chain that the settings turn off', async () => {
    coins = [usdc, usdt, linked]
    // Turning the chain off also drops the old entries:
    spotMeta = async () => new Response('', { status: 500 })
    documents['crosschain:automated'] = {
      hypercore_old: makeMapping('hypercore', 'old')
    }
    documents['coingecko:platforms'] = { hypercore: null }
    assert.deepEqual(Object.keys(await sweep()), [baseKey])

    spotMeta = async () => makeSpotMeta(evmAddress)
    documents['coingecko:platforms'] = {}
    assert.property(await sweep(), coreKey)
    documents.tokenTypes = { hypercore: null }
    assert.notProperty(await sweep(), coreKey)
  })

  it('should not wait forever for the links', async () => {
    documents['crosschain:automated'] = {
      hypercore_old: makeMapping('hypercore', 'old')
    }
    const stalled = new Response(new ReadableStream())
    for (const stall of [
      async () => await new Promise<Response>(() => {}),
      async () => stalled
    ]) {
      spotMeta = stall
      assert.property(await sweep(10), 'hypercore_old')
    }
    assert.match(errors[0], /hyperliquid timed out/)
  })

  it('should give up on a stalled coin list', async () => {
    for (const stall of [
      async () => await new Promise<Response>(() => {}),
      async () => new Response(new ReadableStream())
    ]) {
      coinList = stall
      const error = await sweep(10).catch((error: unknown) => error)
      assert.match(String(error), /coingecko timed out/)
    }
    assert.deepEqual(inserted, [])
  })

  it('should give up on a stalled settings document', async () => {
    for (const id of [
      'tokenTypes',
      'platformPriority',
      'crosschain',
      'crosschain:automated'
    ]) {
      stalledDocument = id
      const error = await sweep(10).catch((error: unknown) => error)
      assert.include(String(error), `rates_settings ${id} timed out`)
    }
  })

  it('should store nothing when the reply format changed', async () => {
    const native = { id: 'btc', symbol: 'btc', name: 'BTC', platforms: {} }
    const reshaped = { ...usdc, platforms: { ethereum: { address: '0x01' } } }
    for (const reply of [
      [],
      [{ ...usdc, name: null }],
      // Coins without a platform say nothing about the format:
      [native, native, native, reshaped]
    ]) {
      coins = reply
      const error = await sweep().catch((error: unknown) => error)
      assert.match(String(error), /unknown format/)
      assert.deepEqual(inserted, [])
    }
  })
})
