import { assert } from 'chai'
import { describe, it } from 'mocha'

import { ONE_HOUR, ONE_MINUTE } from '../src/v3/constants'
import {
  makeTableGetter,
  type TableStore,
  toTargetRates
} from '../src/v3/providers/openexchangerates'
import type { NumberMap } from '../src/v3/types'

describe('openexchangerates toTargetRates', () => {
  const table = { EUR: 0.8, JPY: 150, GBP: 0.75 }

  it('should give the USD value of one unit of each code', () => {
    const rates = toTargetRates(table, 'USD', ['EUR', 'JPY'])
    assert.closeTo(rates.EUR, 1.25, 1e-12)
    assert.closeTo(rates.JPY, 1 / 150, 1e-12)
  })

  it('should cross through USD for another target fiat', () => {
    const rates = toTargetRates(table, 'EUR', ['GBP', 'USD'])
    assert.closeTo(rates.GBP, 0.8 / 0.75, 1e-12)
    assert.closeTo(rates.USD, 0.8, 1e-12)
  })

  it('should leave out codes the table does not have', () => {
    const rates = toTargetRates(table, 'USD', ['EUR', 'BYR'])
    assert.deepEqual(Object.keys(rates), ['EUR'])
  })

  it('should return nothing when the target fiat is unknown', () => {
    assert.deepEqual(toTargetRates(table, 'XYZ', ['EUR']), {})
  })
})

describe('openexchangerates makeTableGetter', () => {
  // Two workers sharing one store, on a clock the test moves. Their request
  // gives the rate `count`, or fails while `down` is set:
  const setup = (): {
    state: { count: number; down: boolean; time: number }
    workers: Array<ReturnType<typeof makeTableGetter>>
  } => {
    const state = { count: 0, down: false, time: 0 }
    let entry = { value: '', expiresAt: 0 }
    const store: TableStore = {
      get: async () => (state.time < entry.expiresAt ? entry.value : null),
      claim: async (value, lifetimeMs) => {
        if (state.time < entry.expiresAt) return false
        entry = { value, expiresAt: state.time + lifetimeMs }
        return true
      },
      set: async (value, lifetimeMs) => {
        entry = { value, expiresAt: state.time + lifetimeMs }
      }
    }
    const fetchTable = async (): Promise<NumberMap> => {
      state.count++
      if (state.down) throw new Error('down')
      return { EUR: state.count }
    }
    const workers = [
      makeTableGetter(fetchTable, store),
      makeTableGetter(fetchTable, store)
    ]
    return { state, workers }
  }

  const assertFails = async (promise: Promise<unknown>): Promise<void> => {
    const error = await promise.then(
      () => undefined,
      (error: unknown) => error
    )
    assert.instanceOf(error, Error)
  }

  it('should share one request between concurrent callers', async () => {
    const { state, workers } = setup()
    const tables = await Promise.all([workers[0](), workers[0]()])
    assert.deepEqual(tables, [{ EUR: 1 }, { EUR: 1 }])
    assert.equal(state.count, 1)
  })

  it('should send one request when two workers miss together', async () => {
    const { state, workers } = setup()
    const tables = await Promise.all([workers[0](), workers[1]()])
    assert.deepEqual(tables, [{ EUR: 1 }, undefined])
    assert.equal(state.count, 1)
    assert.deepEqual(await workers[1](), { EUR: 1 })
  })

  it('should send one failing request when two workers miss together', async () => {
    const { state, workers } = setup()
    state.down = true
    await Promise.all([
      assertFails(workers[0]()),
      workers[1]().then(table => {
        assert.isUndefined(table)
      })
    ])
    assert.equal(state.count, 1)
  })

  it('should share a table between workers for two hours', async () => {
    const { state, workers } = setup()
    await workers[0]()
    state.time = 2 * ONE_HOUR - 1
    assert.deepEqual(await workers[1](), { EUR: 1 })
    state.time = 2 * ONE_HOUR
    assert.deepEqual(await workers[1](), { EUR: 2 })
    assert.deepEqual(await workers[0](), { EUR: 2 })
  })

  it('should make every worker wait a minute after a failure', async () => {
    const { state, workers } = setup()
    state.down = true
    await assertFails(workers[0]())

    state.down = false
    state.time = ONE_MINUTE - 1
    assert.isUndefined(await workers[0]())
    assert.isUndefined(await workers[1]())
    assert.equal(state.count, 1)
    state.time = ONE_MINUTE
    assert.deepEqual(await workers[1](), { EUR: 2 })
  })
})
