import { config } from '../config'
import { snooze } from '../utils/utils'
import { ONE_HOUR } from './constants'
import { checkFixedRates } from './fixedRates'
import {
  apiProviders,
  dbProviders,
  memoryProviders
} from './providers/allProviders'
import { bootstrapV3SyncedDocs } from './syncedDocs'
import type { Frequency, FrequencySeconds, RateEngine } from './types'

const frequencyToMs: Record<Frequency, number> = {
  minute: 60 * 1000,
  hour: ONE_HOUR,
  day: 24 * ONE_HOUR,
  week: 7 * 24 * ONE_HOUR,
  month: 30 * 24 * ONE_HOUR
}

const createEngineLoop = async (
  providerId: string,
  engine: RateEngine,
  frequency: Frequency | FrequencySeconds
): Promise<void> => {
  const delayMs =
    typeof frequency === 'number' ? frequency * 1000 : frequencyToMs[frequency]
  while (true) {
    const startTime = Date.now()
    try {
      await engine()
    } catch (err) {
      console.error(`Engine failed to run '${providerId} ${frequency}':`, err)
    }

    const now = Date.now()
    const timeSinceStart = now - startTime
    const timeToWait = Math.max(0, delayMs - timeSinceStart)
    await snooze(timeToWait)
  }
}

/**
 * Starts every provider's engine loops and returns how many it started.
 * In fixed-rates mode no provider runs, so it starts none.
 */
export const startEngines = (): number => {
  if (config.fixedRates != null) {
    console.log('fixed rates: no engines run')
    return 0
  }

  let started = 0
  const providers = [...memoryProviders, ...dbProviders, ...apiProviders]
  for (const provider of providers) {
    if (provider.engines == null) continue

    for (const engine of provider.engines) {
      ++started
      createEngineLoop(
        provider.providerId,
        engine.engine,
        engine.frequency
      ).catch((e: unknown) => {
        console.error(
          `Engine failed to initialize '${provider.providerId} ${engine.frequency}':`,
          e
        )
      })
    }
  }
  return started
}

async function main(): Promise<void> {
  if (config.fixedRates != null) {
    checkFixedRates(config.fixedRates)
    startEngines()
    // Stay up and idle: a process manager restarts an entry that exits, so
    // exiting would show as a crash loop (pm2.json restarts it on any exit):
    setInterval(() => {}, ONE_HOUR)
    return
  }
  await bootstrapV3SyncedDocs()
  startEngines()
}

// Tests import `startEngines` without starting the engines:
if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error)
    process.exit(1)
  })
}
