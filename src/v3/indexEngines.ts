import { makePeriodicTask, type PeriodicTask } from 'edge-server-tools'

import { config, type FixedRates } from '../config'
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

const startEngines = (): void => {
  const providers = [...memoryProviders, ...dbProviders, ...apiProviders]
  for (const provider of providers) {
    if (provider.engines == null) continue

    for (const engine of provider.engines) {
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
}

/**
 * The fixed-rates engines entry: checks the config, runs no engine, and
 * stays up, idle. A process manager restarts an entry that exits, so exiting
 * would show as a crash loop (pm2.json restarts it on any exit). Returns the
 * idle task.
 */
export const idleForFixedRates = (fixedRates: FixedRates): PeriodicTask => {
  checkFixedRates(fixedRates)
  console.log('fixed rates: no engines run')
  const idle = makePeriodicTask(() => {}, ONE_HOUR)
  idle.start({ wait: true })
  return idle
}

/**
 * Runs every engine, or with `fixedRates` none, returning the idle task.
 * Tests pass their own steps.
 */
export async function main(
  steps = { bootstrapV3SyncedDocs, startEngines }
): Promise<PeriodicTask | undefined> {
  if (config.fixedRates != null) return idleForFixedRates(config.fixedRates)
  await steps.bootstrapV3SyncedDocs()
  steps.startEngines()
}

// Tests import this module without starting the engines:
if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error)
    process.exit(1)
  })
}
