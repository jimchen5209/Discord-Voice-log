import { existsSync as exists, mkdirSync as mkDir } from 'node:fs'
import { scheduleJob } from 'node-schedule'
import { createPrisma } from '../Db/Client'
import { SQLiteCore } from '../Db/SQLiteCore'
import { assertDiscordToken, Discord } from '../Discord/Discord'
import { InstanceConfigError } from '../Fluxer/Discovery'
import { Fluxer } from '../Fluxer/Fluxer'
import type { PlatformRuntime } from '../Platform/Runtime'
import { CacheRefresh } from '../VoiceLog/CacheRefresh'
import { VoiceLog } from '../VoiceLog/VoiceLog'
import type { App } from './App'

// One running platform runtime and the VoiceLog on it
export interface PlatformService {
  runtime: PlatformRuntime
  voiceLog: VoiceLog
}

// Run before anything connects. Returns false (after logging why) when no platform would run.
export function checkPlatforms(app: App) {
  const { discord, fluxer } = app.config.platform
  const logger = app.mainLogger
  if (!discord.enabled && !fluxer.some((instance) => instance.enabled)) {
    logger.fatal('No platform is enabled (platform.discord and every platform.fluxer instance are disabled); nothing to run')
    return false
  }
  if (discord.enabled) assertDiscordToken(app.config)
  return true
}

export function createBot(app: App) {
  const db = new SQLiteCore(createPrisma(app.config.sqlite.databaseUrl), app.mainLogger)
  // One for every platform: the TTS cache is shared by every scope
  const cacheRefresh = new CacheRefresh(app.mainLogger.getSubLogger({ name: 'CacheRefresh' }), app.audio)
  const services: PlatformService[] = []
  if (app.config.platform.discord.enabled) {
    const discord = new Discord(app.config, app.mainLogger, app.lang, app.audio.providerIds())
    services.push({ runtime: discord, voiceLog: new VoiceLog(discord, db.serverConfig, cacheRefresh, app) })
  }
  for (const instance of app.config.platform.fluxer.filter((instance) => instance.enabled)) {
    const fluxer = new Fluxer(instance, app.mainLogger, app.lang, app.audio.providerIds())
    services.push({ runtime: fluxer, voiceLog: new VoiceLog(fluxer, db.serverConfig, cacheRefresh, app) })
  }
  return { db, services, cacheRefresh }
}

// Once for all platforms, before any of them starts
export function startCacheJobs(app: App, cacheRefresh: CacheRefresh) {
  if (!exists('./caches')) mkDir('./caches')
  app.audio.evictCache()
  scheduleJob('0 0 * * *', () => {
    cacheRefresh.refreshCache(undefined)
  })
  // Away from the midnight refresh, so expired files are not removed just before it re-reads them
  scheduleJob('0 12 * * *', () => {
    app.audio.evictCache()
  })
}

// Backoff of a Fluxer instance that failed to start: from 30 s, doubled each time up to 15 min, without end
const RETRY_FIRST_MS = 30 * 1000
const RETRY_MAX_MS = 15 * 60 * 1000

// A wrong token or instance address: trying again does not help
export function isConfigError(error: unknown) {
  if (error instanceof InstanceConfigError) return true
  const { statusCode, code } = (error ?? {}) as { statusCode?: unknown; code?: unknown }
  return statusCode === 401 || statusCode === 403 || code === 'INVALID_TOKEN'
}

// A Fluxer instance that fails to start is tried again later (see RETRY_FIRST_MS), or, on a config error, logged and
// left offline; the other platforms keep running. Its VoiceLog is already set up and starts on its ready.
// Discord failing to start rejects, as before Fluxer existed, so the process exits and is restarted.
// Returns the services that are running, whether any instance will be tried again, and stopRetries to call on shutdown.
export async function startServices(app: App, services: PlatformService[]) {
  const retries = new Set<NodeJS.Timeout>()
  let stopped = false
  // A Fluxer runtime cleans up after itself when start() rejects, so start() can be called again
  const failed = (service: PlatformService, error: unknown, delay: number) => {
    if (stopped) return
    const name = `Fluxer instance "${service.runtime.scope.instanceId}"`
    if (isConfigError(error)) {
      app.mainLogger.error(`${name} failed to start and stays offline; check its config:`, error)
      return
    }
    app.mainLogger.error(`${name} failed to start, trying again in ${delay / 1000} s:`, error)
    const timer = setTimeout(() => {
      retries.delete(timer)
      if (stopped) return
      service.runtime.start().then(
        () => {
          if (stopped) {
            service.runtime.stop().catch((stopError) => app.mainLogger.error(`Failed to stop ${name} during shutdown:`, stopError))
            return
          }
          app.mainLogger.info(`${name} started`)
        },
        (retryError) => failed(service, retryError, Math.min(delay * 2, RETRY_MAX_MS))
      )
    }, delay)
    retries.add(timer)
  }

  const results = await Promise.allSettled(services.map(({ runtime }) => runtime.start()))
  const running: PlatformService[] = []
  results.forEach((result, index) => {
    const service = services[index]
    if (result.status === 'fulfilled') {
      running.push(service)
      return
    }
    if (service.runtime.scope.platform === 'discord') throw result.reason
    failed(service, result.reason, RETRY_FIRST_MS)
  })
  const stopRetries = () => {
    stopped = true
    for (const timer of retries) clearTimeout(timer)
    retries.clear()
  }
  return { running, retrying: retries.size > 0, stopRetries }
}
