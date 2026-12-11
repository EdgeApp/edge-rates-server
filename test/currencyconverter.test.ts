import { assert } from 'chai'
import { describe, it } from 'mocha'

import { groupDateRanges } from '../src/v3/providers/currencyconverter'

describe('currencyconverter groupDateRanges', () => {
  const day = (d: string): string => `${d}T00:00:00.000Z`

  it('should sort dates into one run when they fit a range', () => {
    assert.deepEqual(
      groupDateRanges([
        day('2024-01-03'),
        day('2024-01-01'),
        day('2024-02-01')
      ]),
      [[day('2024-01-01'), day('2024-01-03'), day('2024-02-01')]]
    )
  })

  it('should start a new run once a range would pass the limit', () => {
    assert.deepEqual(
      groupDateRanges(
        [day('2024-01-01'), day('2024-01-05'), day('2024-01-06')],
        5
      ),
      [[day('2024-01-01'), day('2024-01-05')], [day('2024-01-06')]]
    )
  })

  it('should return no runs for no dates', () => {
    assert.deepEqual(groupDateRanges([]), [])
  })
})
