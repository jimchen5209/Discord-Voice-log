import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { describe, it, type TestContext } from 'node:test'
import { Config } from '../../src/Config'
import { CONFIG_VERSION } from '../../src/Config/Upgrade'
import { EXIT_NO_RESTART } from '../../src/Shared/ExitCode'
import { silentLogger, withCwd, withTempDir } from '../helpers'

class ExitError extends Error {
  public readonly code: number | string | null | undefined
  constructor(code: number | string | null | undefined) {
    super(`process.exit(${code})`)
    this.code = code
  }
}

function mockExit(t: TestContext) {
  t.mock.method(process, 'exit', ((code?: number | string | null) => {
    throw new ExitError(code)
  }) as typeof process.exit)
}

describe('Config loader (src/Config/index.ts)', () => {
  it('generates template config.json and exits with EXIT_NO_RESTART when config.json is missing', async (t) => {
    mockExit(t)
    await withTempDir((tempDir) =>
      withCwd(tempDir, () => {
        assert.throws(
          () => new Config(silentLogger()),
          (err: unknown) => err instanceof ExitError && err.code === EXIT_NO_RESTART
        )
        assert.equal(existsSync('config.json'), true)
        const written = JSON.parse(readFileSync('config.json', 'utf-8'))
        assert.equal(written.configVersion, CONFIG_VERSION)
        assert.equal(written.platform.discord.enabled, true)
      })
    )
  })

  it('loads a valid current-version config.json cleanly without exiting', async (t) => {
    mockExit(t)
    await withTempDir((tempDir) =>
      withCwd(tempDir, () => {
        writeFileSync(
          'config.json',
          JSON.stringify({
            configVersion: CONFIG_VERSION,
            platform: {
              discord: { enabled: true, botToken: 'tok-ok', applicationID: 'app-1', publicKey: 'pk-1', admins: ['u1'] },
              fluxer: []
            },
            tts: {
              providers: { 'google-cloud': { apiKey: 'g-1' }, xai: { apiKey: '' }, openrouter: { apiKey: '', instructions: '' } },
              systemVoice: { provider: 'google-translate', lang: 'en', voice: '' }
            },
            sqlite: { databaseUrl: 'file:./custom.db' },
            debug: true
          })
        )
        const cfg = new Config(silentLogger())
        assert.equal(cfg.platform.discord.botToken, 'tok-ok')
        assert.equal(cfg.tts.providers['google-cloud'].apiKey, 'g-1')
        assert.equal(cfg.sqlite.databaseUrl, 'file:./custom.db')
        assert.equal(cfg.debug, true)
      })
    )
  })

  it('backs up and migrates an older configVersion, then exits with EXIT_NO_RESTART', async (t) => {
    mockExit(t)
    await withTempDir((tempDir) =>
      withCwd(tempDir, () => {
        writeFileSync(
          'config.json',
          JSON.stringify({
            configVersion: 5,
            discord: { botToken: 'legacy-tok', applicationID: 'a', publicKey: 'p', admins: ['u1'] },
            googleTTS: { apiKey: 'g-legacy' }
          })
        )
        assert.throws(
          () => new Config(silentLogger()),
          (err: unknown) => err instanceof ExitError && err.code === EXIT_NO_RESTART
        )
        assert.equal(existsSync('config-5.json'), true)
        const upgraded = JSON.parse(readFileSync('config.json', 'utf-8'))
        assert.equal(upgraded.configVersion, CONFIG_VERSION)
        assert.equal(upgraded.platform.discord.botToken, 'legacy-tok')
        assert.equal(upgraded.tts.providers['google-cloud'].apiKey, 'g-legacy')
      })
    )
  })

  it('moves the 6.1 provider keys to the provider ids, keeping self-hosted entries and the system voice', async (t) => {
    mockExit(t)
    const selfHosted = { type: 'openai-speech', endpoint: 'http://127.0.0.1:8000/v1/audio/speech' }
    const tts = {
      providers: { googleTTS: { apiKey: 'g' }, xaiTTS: { apiKey: 'x' }, openrouterTTS: { apiKey: 'o', instructions: 'calm' }, 'f5-tts': selfHosted },
      systemVoice: { provider: 'f5-tts', lang: 'zh-TW', voice: 'v' }
    }
    const expected = {
      providers: { 'google-cloud': { apiKey: 'g' }, xai: { apiKey: 'x' }, openrouter: { apiKey: 'o', instructions: 'calm' }, 'f5-tts': { ...selfHosted, model: '', apiKey: '' } },
      systemVoice: tts.systemVoice
    }
    await withTempDir((tempDir) =>
      withCwd(tempDir, () => {
        const before = JSON.stringify({ configVersion: 6.1, tts })
        writeFileSync('config.json', before)
        assert.throws(
          () => new Config(silentLogger()),
          (err: unknown) => err instanceof ExitError && err.code === EXIT_NO_RESTART
        )
        assert.equal(readFileSync('config-6.1.json', 'utf-8'), before)
        assert.deepEqual(JSON.parse(readFileSync('config.json', 'utf-8')).tts, expected)

        // The upgraded file loads, and is saved again unchanged
        assert.deepEqual(new Config(silentLogger()).tts, expected)
        assert.deepEqual(JSON.parse(readFileSync('config.json', 'utf-8')).tts, expected)

        // Older keys in a file that already has the current version are moved too, without a restart
        writeFileSync('config.json', JSON.stringify({ configVersion: CONFIG_VERSION, tts }))
        assert.deepEqual(new Config(silentLogger()).tts, expected)
        assert.deepEqual(JSON.parse(readFileSync('config.json', 'utf-8')).tts, expected)
        assert.deepEqual(readdirSync('.').sort(), ['config-6.1.json', 'config.json'])
      })
    )
  })

  it('exits without a backup or a change when provider settings conflict or a self-hosted entry is invalid', async (t) => {
    mockExit(t)
    const configs = [
      { tts: { providers: { googleTTS: { apiKey: 'a' }, 'google-cloud': { apiKey: 'b' } } } },
      { googleAPIKey: 'a', googleTTS: { apiKey: 'b' } },
      { tts: { providers: { 'f5-tts': { endpoint: 'http://127.0.0.1:8000/v1/audio/speech' } } } }
    ]
    await withTempDir((tempDir) =>
      withCwd(tempDir, () => {
        for (const configVersion of [6.1, CONFIG_VERSION]) {
          for (const config of configs) {
            const before = JSON.stringify({ configVersion, ...config })
            writeFileSync('config.json', before)
            assert.throws(
              () => new Config(silentLogger()),
              (err: unknown) => err instanceof ExitError && err.code === EXIT_NO_RESTART
            )
            assert.equal(readFileSync('config.json', 'utf-8'), before)
            assert.deepEqual(readdirSync('.'), ['config.json'])
          }
        }
      })
    )
  })

  it('refuses to overwrite config.json on newer configVersion, validation errors, or invalid JSON', async (t) => {
    mockExit(t)
    await withTempDir((tempDir) =>
      withCwd(tempDir, () => {
        // 1. Future configVersion
        const futureRaw = JSON.stringify({ configVersion: 99 })
        writeFileSync('config.json', futureRaw)
        assert.throws(
          () => new Config(silentLogger()),
          (err: unknown) => err instanceof ExitError && err.code === EXIT_NO_RESTART
        )
        assert.equal(readFileSync('config.json', 'utf-8'), futureRaw)

        // 2. Validation problem (insecure Fluxer origin) leaves config untouched
        const badRaw = JSON.stringify({
          configVersion: CONFIG_VERSION,
          platform: {
            discord: { enabled: false, botToken: '', applicationID: '', publicKey: '', admins: [] },
            fluxer: [{ id: 'main', enabled: true, origin: 'http://insecure.example', botToken: 'tok', admins: [], voice: false }]
          }
        })
        writeFileSync('config.json', badRaw)
        assert.throws(
          () => new Config(silentLogger()),
          (err: unknown) => err instanceof ExitError && err.code === EXIT_NO_RESTART
        )
        assert.equal(readFileSync('config.json', 'utf-8'), badRaw)

        // 3. Invalid JSON throws SyntaxError without overwriting
        writeFileSync('config.json', '{not valid json')
        assert.throws(() => new Config(silentLogger()), SyntaxError)
        assert.equal(readFileSync('config.json', 'utf-8'), '{not valid json')
      })
    )
  })
})
