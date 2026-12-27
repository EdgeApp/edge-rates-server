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
  let documents: Record<string, object>
  let errors: string[]
  let inserted: string[]
  let rev = 0

  const db = {
    get: async (id: string): Promise<unknown> => ({
      _id: id,
      ...documents[id],
      // A synced document ignores a rev it has already seen:
      _rev: String(++rev)
    }),
    insert: async (doc: any): Promise<unknown> => {
      inserted.push(doc._id)
      documents[doc._id] = doc
      return { ok: true, rev: String(++rev) }
    }
  }
  const sweep = async (): Promise<CrossChainMapping> => {
    for (const doc of coingeckoSyncedDocuments) await doc.sync(db as any)
    inserted = []
    await sweepTokenMappings(db)
    const { _id, _rev, ...mappings } = documents['crosschain:automated'] as any
    return mappings
  }

  beforeEach(() => {
    coins = [usdc, usdt]
    documents = {}
    errors = []
    inserted = []
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }
    global.fetch = async input => {
      const { url } = new Request(input)
      if (url.includes('/coins/list')) {
        return new Response(JSON.stringify(coins))
      }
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
