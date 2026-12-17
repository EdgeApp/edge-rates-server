import { assert } from 'chai'
import { describe, it } from 'mocha'

import { toTargetRates } from '../src/v3/providers/openexchangerates'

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
