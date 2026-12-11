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
    [day('2024-01-02'), ['EUR', 'GBP']]
  ])

  // Calls finish in no set order, so compare them sorted:
  const sorted = (calls: Call[]): Call[] =>
    [...calls].sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b))
    )

  it('should ask for each code over its dates, one pair per request', async () => {
    const { calls, fetchRates } = makeFetch(true)
    const out = await fetchPastRates('USD', codesByDate, fetchRates)

    assert.deepEqual(
      sorted(calls),
      sorted([
        { codes: ['EUR'], dates: [day('2024-01-01'), day('2024-01-02')] },
        { codes: ['GBP'], dates: [day('2024-01-02')] }
      ])
    )
    assert.deepEqual(out.get(day('2024-01-01')), { EUR: 1 })
    assert.deepEqual(out.get(day('2024-01-02')), { EUR: 1, GBP: 1 })
  })

  // A hundred codes on two dates, so every range that fails adds two retries:
  const manyCodes = Array.from({ length: 100 }, (_, i) => `C${i}`)
  const manyByDate = new Map([
    [d1, manyCodes],
    [d2, manyCodes]
  ])

  it('should open at most 20 requests at once, retries included', async () => {
    let open = 0
    let mostOpen = 0
    let count = 0
    const out = await fetchPastRates(
      'USD',
      manyByDate,
      async (targetFiat, codes, dates) => {
        count++
        mostOpen = Math.max(mostOpen, ++open)
        await new Promise(resolve => setImmediate(resolve))
        open--
        if (dates.length > 1) throw new Error('range refused')
        return answerAll(codes, dates)
      }
    )

    assert.equal(mostOpen, 20)
    assert.equal(count, 300)
    assert.lengthOf(Object.keys(out.get(d1) ?? {}), 100)
    assert.lengthOf(Object.keys(out.get(d2) ?? {}), 100)
  })

  it('should stop sending queued requests after five seconds', async () => {
    let time = 0
    let count = 0
    await fetchPastRates(
      'USD',
      manyByDate,
      async () => {
        count++
        await new Promise(resolve => setImmediate(resolve))
        time = 5000
        throw new Error('timed out')
      },
      () => time
    )

    assert.equal(count, 20)
  })

  it('should ask for each date alone when a range request fails', async () => {
    const { calls, fetchRates } = makeFetch(false)
    const out = await fetchPastRates('USD', codesByDate, fetchRates)

    assert.deepEqual(
      sorted(calls),
      sorted([
        { codes: ['EUR'], dates: [day('2024-01-01'), day('2024-01-02')] },
        { codes: ['EUR'], dates: [day('2024-01-01')] },
        { codes: ['EUR'], dates: [day('2024-01-02')] },
        { codes: ['GBP'], dates: [day('2024-01-02')] }
      ])
    )
    assert.deepEqual(out.get(day('2024-01-01')), { EUR: 1 })
    assert.deepEqual(out.get(day('2024-01-02')), { EUR: 1, GBP: 1 })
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
