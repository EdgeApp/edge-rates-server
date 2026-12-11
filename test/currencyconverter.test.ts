import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  fetchPastRates,
  groupDateRanges
} from '../src/v3/providers/currencyconverter'
import type { RateBuckets } from '../src/v3/types'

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

describe('currencyconverter fetchPastRates', () => {
  const day = (d: string): string => `${d}T00:00:00.000Z`

  interface Call {
    codes: string[]
    dates: string[]
  }

  // A stand-in for the request: answers single dates, and ranges only when
  // `rangesWork` is set, recording every call it gets:
  const makeFetch = (
    rangesWork: boolean
  ): {
    calls: Call[]
    fetchRates: (
      targetFiat: string,
      codes: string[],
      dates: string[]
    ) => Promise<RateBuckets>
  } => {
    const calls: Call[] = []
    const fetchRates = async (
      targetFiat: string,
      codes: string[],
      dates: string[]
    ): Promise<RateBuckets> => {
      calls.push({ codes, dates })
      if (dates.length > 1 && !rangesWork) throw new Error('range refused')
      const out: RateBuckets = new Map()
      for (const date of dates) {
        out.set(date, Object.fromEntries(codes.map(code => [code, 1])))
      }
      return out
    }
    return { calls, fetchRates }
  }

  const codesByDate = new Map([
    [day('2024-01-01'), ['EUR']],
    [day('2024-01-02'), ['GBP']]
  ])

  it('should ask for a run of dates in one request', async () => {
    const { calls, fetchRates } = makeFetch(true)
    const out = await fetchPastRates('USD', codesByDate, fetchRates)

    assert.deepEqual(calls, [
      { codes: ['EUR', 'GBP'], dates: [day('2024-01-01'), day('2024-01-02')] }
    ])
    assert.deepEqual(Array.from(out.keys()), [
      day('2024-01-01'),
      day('2024-01-02')
    ])
  })

  it('should ask for each date alone when the range request fails', async () => {
    const { calls, fetchRates } = makeFetch(false)
    const out = await fetchPastRates('USD', codesByDate, fetchRates)

    assert.deepEqual(calls.slice(1), [
      { codes: ['EUR'], dates: [day('2024-01-01')] },
      { codes: ['GBP'], dates: [day('2024-01-02')] }
    ])
    assert.deepEqual(out.get(day('2024-01-01')), { EUR: 1 })
    assert.deepEqual(out.get(day('2024-01-02')), { GBP: 1 })
  })

  it('should fail when a single date fails', async () => {
    const fetchRates = async (): Promise<RateBuckets> => {
      throw new Error('down')
    }
    let failed = false
    try {
      await fetchPastRates(
        'USD',
        new Map([[day('2024-01-01'), ['EUR']]]),
        fetchRates
      )
    } catch (error) {
      failed = true
    }
    assert.isTrue(failed)
  })
})
