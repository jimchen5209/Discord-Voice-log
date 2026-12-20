import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { gracefulShutdown } from 'node-schedule'
import type { App } from '../../src/App/App'
import { checkPlatforms, createBot, type PlatformService, startCacheJobs, startServices } from '../../src/App/Bot'
import { InstanceConfigError } from '../../src/Fluxer/Discovery'
import type { PlatformRuntime } from '../../src/Platform/Runtime'
import { Lang } from '../../src/Shared/Lang'
import type { CacheRefresh } from '../../src/VoiceLog/CacheRefresh'
import type { VoiceLog } from '../../src/VoiceLog/VoiceLog'
import { silentLogger, withCwd, withTempDir } from '../helpers'

function makeFakeApp(platform: App['config']['platform'], databaseUrl = 'file:./test.db'): App {
  return {
    mainLogger: silentLogger(),
    config: {
      platform,
      sqlite: { databaseUrl }
    } as App['config'],
    lang: new Lang(silentLogger()),
    audio: {
      providerIds: () => ['google-translate'],
      evictCache: async () => ({ removed: 0, freedBytes: 0, keptBytes: 0 })
    } as unknown as App['audio'],
    pluginManager: { voiceOverwrites: [] } as unknown as App['pluginManager']
  }
}

function makeService(platform: 'discord' | 'fluxer', instanceId: string, startImpl: () => Promise<void>, stopImpl: () => Promise<void> = async () => undefined): PlatformService {
  const runtime = {
    scope: { platform, instanceId },
    start: startImpl,
    stop: stopImpl
  } as unknown as PlatformRuntime
  return { runtime, voiceLog: {} as VoiceLog }
}

describe('Bot boot helpers (src/App/Bot.ts)', () => {
  it('checkPlatforms rejects all-disabled config, enforces Discord token, and accepts valid configs', () => {
    const disabledApp = makeFakeApp({
      discord: { enabled: false, botToken: '', applicationID: '', publicKey: '', admins: [] },
      fluxer: [{ id: 'main', enabled: false, origin: 'https://fluxer.app', botToken: 't', admins: [], voice: false }]
    })
    assert.equal(checkPlatforms(disabledApp), false)

    const missingTokenApp = makeFakeApp({
      discord: { enabled: true, botToken: '', applicationID: '', publicKey: '', admins: [] },
      fluxer: []
    })
    assert.throws(() => checkPlatforms(missingTokenApp), /Discord token missing/)

    const validFluxerOnly = makeFakeApp({
      discord: { enabled: false, botToken: '', applicationID: '', publicKey: '', admins: [] },
      fluxer: [{ id: 'main', enabled: true, origin: 'https://fluxer.app', botToken: 't', admins: [], voice: false }]
    })
    assert.equal(checkPlatforms(validFluxerOnly), true)
  })

  it('startServices propagates Discord startup failure, keeps permanent Fluxer config errors offline, and retries transient Fluxer failures', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const app = makeFakeApp({
      discord: { enabled: false, botToken: '', applicationID: '', publicKey: '', admins: [] },
      fluxer: []
    })

    // 1. Discord startup failure rejects immediately
    await assert.rejects(
      () =>
        startServices(app, [
          makeService('discord', 'discord', async () => {
            throw new Error('discord gateway down')
          })
        ]),
      /discord gateway down/
    )

    // 2. Permanent Fluxer config/auth errors (InstanceConfigError, 401, 403, INVALID_TOKEN) stay offline with retrying=false
    const okService = makeService('fluxer', 'ok', async () => undefined)
    const permErrors: unknown[] = [new InstanceConfigError('bad origin'), { statusCode: 401 }, { statusCode: 403 }, { code: 'INVALID_TOKEN' }]
    const permServices = permErrors.map((err, idx) =>
      makeService('fluxer', `bad-${idx}`, async () => {
        throw err
      })
    )
    const permRes = await startServices(app, [okService, ...permServices])
    assert.deepEqual(permRes.running, [okService])
    assert.equal(permRes.retrying, false)
    permRes.stopRetries()

    // 3. Transient Fluxer error schedules 30s -> 60s retry and succeeds on attempt 3
    let attempts = 0
    const flakyService = makeService('fluxer', 'flaky', async () => {
      attempts++
      if (attempts < 3) throw new Error('ECONNRESET')
    })
    const retryRes = await startServices(app, [flakyService])
    assert.equal(retryRes.running.length, 0)
    assert.equal(retryRes.retrying, true)
    assert.equal(attempts, 1)

    t.mock.timers.tick(30_000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(attempts, 2)

    t.mock.timers.tick(60_000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(attempts, 3)
    retryRes.stopRetries()

    // 4. stopRetries() cancels pending timers before they fire AND stops an in-flight retry that resolves after shutdown
    let cancelledAttempts = 0
    const pendingService = makeService('fluxer', 'pending', async () => {
      cancelledAttempts++
      throw new Error('offline')
    })
    const cancelRes = await startServices(app, [pendingService])
    assert.equal(cancelRes.retrying, true)
    assert.equal(cancelledAttempts, 1)
    cancelRes.stopRetries()
    t.mock.timers.tick(60_000)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(cancelledAttempts, 1)

    let releaseSlow!: () => void
    let stoppedAfterShutdown = false
    let slowAttempts = 0
    const slowService = makeService(
      'fluxer',
      'slow',
      () => {
        slowAttempts++
        if (slowAttempts === 1) return Promise.reject(new Error('transient'))
        return new Promise<void>((resolve) => {
          releaseSlow = resolve
        })
      },
      async () => {
        stoppedAfterShutdown = true
      }
    )
    const slowRes = await startServices(app, [slowService])
    t.mock.timers.tick(30_000)
    await new Promise((resolve) => setImmediate(resolve))
    slowRes.stopRetries()
    releaseSlow()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stoppedAfterShutdown, true)
  })

  it('createBot wires enabled Discord and Fluxer services and startCacheJobs initializes ./caches and schedules jobs', async () => {
    await withTempDir(async (tempDir) => {
      const dbPath = join(tempDir, 'bot.db')
      const app = makeFakeApp(
        {
          discord: { enabled: true, botToken: 'tok', applicationID: '123', publicKey: '0'.repeat(64), admins: [] },
          fluxer: [
            { id: 'enabled-f', enabled: true, origin: 'https://fluxer.example', botToken: 'f-tok', admins: [], voice: false },
            { id: 'disabled-f', enabled: false, origin: 'https://fluxer.example', botToken: 'f-tok', admins: [], voice: false }
          ]
        },
        `file:${dbPath}`
      )

      const { db, services, cacheRefresh } = createBot(app)
      try {
        assert.equal(services.length, 2)
        assert.equal(services[0].runtime.scope.platform, 'discord')
        assert.equal(services[1].runtime.scope.instanceId, 'enabled-f')

        let evicted = 0
        app.audio.evictCache = async () => {
          evicted++
          return { removed: 0, freedBytes: 0, keptBytes: 0 }
        }
        await withCwd(tempDir, async () => {
          try {
            startCacheJobs(app, cacheRefresh as CacheRefresh)
            assert.equal(existsSync(join(tempDir, 'caches')), true)
            assert.equal(evicted, 1)
          } finally {
            await gracefulShutdown()
          }
        })
      } finally {
        await db.close()
      }
    })
  })
})
