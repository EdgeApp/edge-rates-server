import { assert } from 'chai'
import { describe, it } from 'mocha'

import { parseCoinstoreResponse } from '../src/v3/providers/coinstore'

describe('coinstore parseCoinstoreResponse', () => {
  it('should read the LLD price from its latest trade', () => {
    const rates = parseCoinstoreResponse({
      code: 0,
      data: [{ symbol: 'LLDUSDT', price: '0.0804', time: 1797007362 }]
    })
    assert.deepEqual(rates, { LLD: 0.0804 })
  })

  it('should return nothing when there are no trades', () => {
    assert.deepEqual(parseCoinstoreResponse({ code: 0, data: [] }), {})
  })

  it('should not return a zero price as a rate', () => {
    const rates = parseCoinstoreResponse({
      code: 0,
      data: [{ symbol: 'LLDUSDT', price: '0' }]
    })
    assert.deepEqual(rates, {})
  })

  it('should report the error in a 200 response', () => {
    assert.throws(
      () => parseCoinstoreResponse({ message: 'service-not-found', code: 404 }),
      'Coinstore returned code 404: service-not-found'
    )
  })
})
