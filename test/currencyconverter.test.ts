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
  const d1 = day('2024-01-01')
  const d2 = day('2024-01-02')
  const d3 = day('2024-01-03')

  interface Call {
    codes: string[]
    dates: string[]
  }
  type Answer = (codes: string[], dates: string[]) => RateBuckets

  // A stand-in for the request that records every call and answers through
  // `answer`, which may throw to fail the request:
  const makeFetch = (
    answer: Answer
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
      return answer(codes, dates)
    }
    return { calls, fetchRates }
  }

  // Answers every code on every date it is asked for:
  const answerAll: Answer = (codes, dates) =>
    new Map(
      dates.map(date => [date, Object.fromEntries(codes.map(c => [c, 1]))])
    )

  // Calls finish in no set order, so compare them sorted:
  const sorted = (calls: Call[]): Call[] =>
    [...calls].sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b))
    )

  const codesByDate = new Map([
    [d1, ['EUR']],
    [d2, ['EUR', 'GBP']]
  ])

  it('should ask for each code over its dates, one pair per request', async () => {
    const { calls, fetchRates } = makeFetch(answerAll)
    const out = await fetchPastRates('USD', codesByDate, fetchRates)

    assert.deepEqual(
      sorted(calls),
      sorted([
        { codes: ['EUR'], dates: [d1, d2] },
        { codes: ['GBP'], dates: [d2] }
      ])
    )
    assert.deepEqual(out.get(d1), { EUR: 1 })
    assert.deepEqual(out.get(d2), { EUR: 1, GBP: 1 })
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
    const { calls, fetchRates } = makeFetch((codes, dates) => {
      if (dates.length > 1) throw new Error('range refused')
      return answerAll(codes, dates)
    })
    const out = await fetchPastRates('USD', codesByDate, fetchRates)

    assert.deepEqual(
      sorted(calls),
      sorted([
        { codes: ['EUR'], dates: [d1, d2] },
        { codes: ['EUR'], dates: [d1] },
        { codes: ['EUR'], dates: [d2] },
        { codes: ['GBP'], dates: [d2] }
      ])
    )
    assert.deepEqual(out.get(d1), { EUR: 1 })
    assert.deepEqual(out.get(d2), { EUR: 1, GBP: 1 })
  })

  it('should keep what a short range returned and ask only for the rest', async () => {
    const { calls, fetchRates } = makeFetch((codes, dates) =>
      // The range answers its first date only:
      answerAll(codes, dates.length > 1 ? [dates[0]] : dates)
    )
    const out = await fetchPastRates(
      'USD',
      new Map([
        [d1, ['EUR']],
        [d2, ['EUR']],
        [d3, ['EUR']]
      ]),
      fetchRates
    )

    assert.deepEqual(
      sorted(calls),
      sorted([
        { codes: ['EUR'], dates: [d1, d2, d3] },
        { codes: ['EUR'], dates: [d2] },
        { codes: ['EUR'], dates: [d3] }
      ])
    )
    assert.deepEqual(out.get(d1), { EUR: 1 })
    assert.deepEqual(out.get(d2), { EUR: 1 })
    assert.deepEqual(out.get(d3), { EUR: 1 })
  })

  it('should ask for each date alone when a range leaves the code out', async () => {
    const { calls, fetchRates } = makeFetch((codes, dates) =>
      dates.length > 1 ? new Map() : answerAll(codes, dates)
    )
    const out = await fetchPastRates(
      'USD',
      new Map([
        [d1, ['EUR']],
        [d2, ['EUR']]
      ]),
      fetchRates
    )

    assert.equal(calls.length, 3)
    assert.deepEqual(out.get(d1), { EUR: 1 })
    assert.deepEqual(out.get(d2), { EUR: 1 })
  })

  it('should leave out a date that fails alone and keep the rest', async () => {
    const { fetchRates } = makeFetch((codes, dates) => {
      if (dates.length > 1) throw new Error('range refused')
      if (dates[0] === d2) throw new Error('down')
      return answerAll(codes, dates)
    })
    const out = await fetchPastRates(
      'USD',
      new Map([
        [d1, ['EUR']],
        [d2, ['EUR']],
        [d3, ['EUR']]
      ]),
      fetchRates
    )

    assert.deepEqual(out.get(d1), { EUR: 1 })
    assert.isUndefined(out.get(d2))
    assert.deepEqual(out.get(d3), { EUR: 1 })
  })

  it('should keep other codes when one code fails', async () => {
    const { fetchRates } = makeFetch((codes, dates) => {
      if (codes[0] === 'GBP') throw new Error('down')
      return answerAll(codes, dates)
    })
    const out = await fetchPastRates('USD', codesByDate, fetchRates)

    assert.deepEqual(out.get(d1), { EUR: 1 })
    assert.deepEqual(out.get(d2), { EUR: 1 })
  })
})
