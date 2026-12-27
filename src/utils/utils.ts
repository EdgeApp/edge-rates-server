import type { AssetMap, NewRates, RateMap, ReturnRate } from '../rates'
import { config } from './../config'

const { defaultFiatCode: DEFAULT_FIAT } = config

/*
 * Returns string value of date "normalized" by floor'ing to nearest
 * 30 seconds and translating to UTC time.  Or returns undefined if dateSrc
 * is invalid.
 */
export function normalizeDate(dateSrc: string): string {
  const dateNorm = new Date(dateSrc)
  dateNorm.setSeconds(dateNorm.getSeconds() < 30 ? 0 : 30)
  dateNorm.setMilliseconds(0)
  return dateNorm.toISOString()
}

export const snooze = async (ms: number): Promise<void> => {
  await new Promise((resolve: Function) => setTimeout(resolve, ms))
}

/**
 * Rejects if the work takes too long. The signal cancels a request, including
 * the reading of its body.
 */
export const withTimeout = async <T>(
  name: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${name} timed out after ${timeoutMs}ms`))
      controller.abort()
    }, timeoutMs)
  })
  try {
    return await Promise.race([run(controller.signal), timeout])
  } finally {
    if (timer != null) clearTimeout(timer)
  }
}

export const getNullRateArray = (rates: ReturnRate[]): ReturnRate[] => {
  return rates.filter(rate => rate.exchangeRate == null)
}

export const checkConstantCode = (
  code: string,
  constantCurrencyCodes: AssetMap
): string => constantCurrencyCodes[code] ?? code

export const isNotANumber = (value: string): boolean => {
  if (
    Number.isNaN(Number(value)) ||
    value.includes(',') ||
    value === '' ||
    /\s/.test(value)
  )
    return true

  return false
}

export const combineRates = (
  currentRates: NewRates,
  incomingRates: NewRates[]
): NewRates => {
  incomingRates.forEach(response => {
    Object.keys(response).forEach(date => {
      if (currentRates[date] == null) currentRates[date] = {}
      Object.assign(currentRates[date], response[date])
    })
  })

  return currentRates
}

export const logger = (...args): void => {
  const isoDate = new Date().toISOString()
  let result = `${isoDate} - `
  for (const arg of args) {
    if (typeof arg === 'string') result += `${arg}, `
    else if (arg instanceof Error) result += arg.message
    else result += `\n${JSON.stringify(arg)}`
  }
  console.log(result)
}

type IsoOp = (code: string) => string
type IsoOpObject = (code: any) => string

export const isIsoCode = (code: string): boolean => code.startsWith('iso:')

export const subIso: IsoOp = code =>
  isIsoCode(code) ? code.split(':')[1] : code

export const addIso: IsoOp = code => (!isIsoCode(code) ? `iso:${code}` : code)

// Will uppercase a crypto code but not an iso: fiat code
export const safeUpperCase = (code: string): string =>
  isIsoCode(code) ? code : code.toUpperCase()

export const toCurrencyPair = (
  codeA: string,
  codeB: string = DEFAULT_FIAT
): string => `${codeA}_${codeB}`

export const toIsoPair =
  (opA: IsoOp, opB: IsoOp = opA) =>
  (codeA: string, codeB: string = DEFAULT_FIAT) =>
    toCurrencyPair(opA(codeA), opB(codeB))

export const fromFiatToFiat = toIsoPair(addIso, addIso)

export const fromCryptoToFiatCurrencyPair = toIsoPair(subIso, addIso)

export const currencyCodeArray = (pair: string): string[] => pair.split('_')

const getUpperCaseCode = (pair: string, index: number): string => {
  const code = currencyCodeArray(pair)[index]
  return isIsoCode(code) ? code : code.toUpperCase()
}

export const fromCode = (pair: string): string => getUpperCaseCode(pair, 0)

export const toCode = (pair: string): string => getUpperCaseCode(pair, 1)

export const hasUniqueId = (code: string, assetMap: AssetMap): boolean =>
  assetMap[code] != null

export const invertPair = (pair: string): string =>
  `${toCode(pair)}_${fromCode(pair)}`

export const invertCodeMapKey = (id: string, assetMap: AssetMap): string =>
  Object.keys(assetMap).find(key => assetMap[key] === id) ??
  'FAKE_CODE_TO_SATISFY_TYPECHECKER'

export const createReducedRateMapArray =
  <T>(
    createCurrencyPair: IsoOpObject,
    createCurrencyQuote: (code: T) => string
  ) =>
  (data: T[]): RateMap =>
    data.reduce((out, code) => {
      return {
        ...out,
        [createCurrencyPair(code)]: createCurrencyQuote(code)
      }
    }, {})

const useCurrencyCodeAsIs = (code: string): string => code

export const createReducedRateMap =
  <T>(
    createCurrencyPair: IsoOp,
    createCurrencyQuote: (rates: T, code: string) => string,
    uniqueId: (id: string, assetMap: AssetMap) => string = useCurrencyCodeAsIs
  ) =>
  (data, assetMap = {}): RateMap =>
    Object.keys(data).reduce((out, code) => {
      return {
        ...out,
        [createCurrencyPair(uniqueId(code, assetMap).toUpperCase())]:
          createCurrencyQuote(data, code)
      }
    }, {})

export const dateOnly = (date: string): string => date.split('T')[0]

// Unique ID utils

interface Asset {
  id: string | number
  symbol: string
}

const assetCode = (asset: Asset): string => asset.symbol.toUpperCase()

const assetId = (asset: Asset): string => asset.id.toString()

export const assetMapReducer = createReducedRateMapArray(assetCode, assetId)

export const assetMapCombiner = (
  edgeMap: AssetMap,
  providerMap: AssetMap
): AssetMap => ({ ...providerMap, ...edgeMap })

const ONE_DAY = 1000 * 60 * 60 * 24

export const memoize = <T>(
  func: (...args) => Promise<T>,
  key: string,
  timeLimit: number = ONE_DAY
): (() => Promise<T>) => {
  const cache: Record<string, T> | object = {}
  const expiration: Record<string, number> = {}
  return async (...args) => {
    try {
      if (expiration[key] == null || expiration[key] < Date.now()) {
        logger('Updating ' + key + ' cache...')

        const res = await func(...args)
        if (res != null) {
          cache[key] = res
          expiration[key] = Date.now() + timeLimit
        }
      }
    } catch (e) {
      logger('memoize', key, e)
    }
    return cache[key] ?? {}
  }
}

const mutexMap = {}

export const createAssetMaps = async (
  edgeMap: AssetMap,
  func: () => Promise<AssetMap>
): Promise<AssetMap> => {
  if (mutexMap[func.name] === true)
    throw new Error(`createAssetMaps ${func.name} query already in progress `)
  mutexMap[func.name] = true

  try {
    const newAssets = await func()
    return assetMapCombiner(edgeMap, newAssets)
  } catch (e) {
    logger('createAssetMaps ', func.name, e)
    throw e
  } finally {
    mutexMap[func.name] = false
  }
}

export const daysBetween = (date1: Date, date2: Date): number => {
  const oneDay = 24 * 60 * 60 * 1000 // One day in milliseconds
  const diffDays = Math.round(
    Math.abs((date2.getTime() - date1.getTime()) / oneDay)
  )
  return diffDays
}

export const getDelay = (params: {
  now: Date
  offsetSeconds: number
  intervalSeconds: number
}): number => {
  const { now, intervalSeconds, offsetSeconds } = params
  const intervalMs = intervalSeconds * 1000
  const ms = now.getMilliseconds()
  const s = now.getSeconds() - (offsetSeconds % 60)
  const m = now.getMinutes() - Math.floor(offsetSeconds / 60)

  const msSinceStartOfHour = m * 60000 + s * 1000 + ms
  const delay = intervalMs - (msSinceStartOfHour % intervalMs)

  return delay
}

export const withinLastFiveMinutes = (date: string): boolean => {
  return Date.now() - new Date(date).getTime() < 1000 * 60 * 5
}
