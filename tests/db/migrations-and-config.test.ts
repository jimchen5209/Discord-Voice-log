import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import Database from 'better-sqlite3'
import { backupConfigFile, CONFIG_VERSION, compareVersion, migrateConfig } from '../../src/Config/Upgrade'
import { mergeTTS, type RawTTSConfig } from '../../src/Config/Upgrade/TTS'
import { layoutProblems, legacyMemberFiles, moveToDiscordDir, scopeDirs, unmovedFiles } from '../../src/Migration/assets/layout'
import { planAssets, preflightData } from '../../src/Migration/assets/plan'
import { backup, readBackup, restore } from '../../src/Migration/backup'
import { MONGO_TTS_PROVIDERS, preflightMongoDump } from '../../src/Migration/import-mongo'
import { databaseLocked, integrityProblems, migrationNames, unmappedTTSTypes, vacuumInto } from '../../src/Migration/sqlite'
import { mockSleep, silentLogger, withCwd, withTempDir } from '../helpers'

const REPO_ROOT = resolve(__dirname, '../../..')
const PRISMA_CLI = join(REPO_ROOT, 'node_modules/prisma/build/index.js')

const EXPECTED_MIGRATIONS = [
  '20260514035558_init_sqlite',
  '20261030120000_tts_provider',
  '20261108080000_platform_scope',
  '20261115120000_voice_channels',
  '20261129215000_voice_fallback'
]

describe('Prisma migrations & SQLite helpers', () => {
  it('applies all 5 Prisma migrations onto an empty SQLite file and verifies migrationNames, vacuumInto, integrityProblems, and databaseLocked', async (t) => {
    const waits = mockSleep(t)
    await withTempDir(async (tempDir) => {
      const dbPath = join(tempDir, 'voice-log.db')
      const prismaConfigPath = join(tempDir, 'prisma.config.mjs')
      const schemaPath = join(REPO_ROOT, 'prisma/schema.prisma')
      const migrationsPath = join(REPO_ROOT, 'prisma/migrations')

      writeFileSync(
        prismaConfigPath,
        `export default {
  schema: ${JSON.stringify(schemaPath)},
  datasource: { url: ${JSON.stringify(`file:${dbPath}`)} },
  migrations: { path: ${JSON.stringify(migrationsPath)} }
}\n`
      )

      execFileSync(process.execPath, [PRISMA_CLI, 'migrate', 'deploy', '--config', prismaConfigPath], {
        cwd: REPO_ROOT,
        stdio: 'pipe'
      })

      assert.deepEqual(migrationNames(dbPath, 'applied'), EXPECTED_MIGRATIONS)
      assert.deepEqual(migrationNames(dbPath, 'failed'), [])
      assert.deepEqual(integrityProblems(dbPath), [])
      assert.equal(
        await databaseLocked(dbPath, () => {
          assert.fail('unlocked db should not retry')
        }),
        false
      )

      // Hold an exclusive lock on a second connection: stays locked across all retries -> true
      const holder = new Database(dbPath)
      try {
        holder.exec('BEGIN EXCLUSIVE')
        const attempts: number[] = []
        assert.equal(
          await databaseLocked(dbPath, (attempt) => {
            attempts.push(attempt)
          }),
          true
        )
        assert.deepEqual(attempts, [1, 2, 3, 4])
        assert.deepEqual(waits, [2000, 2000, 2000, 2000])

        // Releasing the lock during retries lets databaseLocked succeed and return false
        const releaseAttempts: number[] = []
        assert.equal(
          await databaseLocked(dbPath, (attempt) => {
            releaseAttempts.push(attempt)
            if (attempt === 2) holder.exec('ROLLBACK')
          }),
          false
        )
        assert.deepEqual(releaseAttempts, [1, 2])
      } finally {
        if (holder.inTransaction) holder.exec('ROLLBACK')
        holder.close()
      }

      const copyPath = join(tempDir, 'vacuum-copy.db')
      vacuumInto(dbPath, copyPath)
      assert.equal(existsSync(copyPath), true)
      assert.deepEqual(integrityProblems(copyPath), [])

      // Corrupted SQLite file reports integrity problems
      const corruptPath = join(tempDir, 'corrupt.db')
      writeFileSync(corruptPath, 'this is definitely not a sqlite database')
      assert.equal(integrityProblems(corruptPath).length > 0, true)

      // Non-existent path returns empty lists cleanly
      assert.deepEqual(migrationNames(join(tempDir, 'missing.db'), 'applied'), [])
    })
  })

  it('unmappedTTSTypes detects unknown legacy ttsType rows on pre-migration schema', async () => {
    await withTempDir((tempDir) => {
      const dbPath = join(tempDir, 'legacy.db')
      const db = new Database(dbPath)
      try {
        db.exec('CREATE TABLE serverConfig (serverID TEXT PRIMARY KEY, ttsType TEXT NOT NULL)')
        db.prepare('INSERT INTO serverConfig (serverID, ttsType) VALUES (?, ?)').run('g1', 'google')
        db.prepare('INSERT INTO serverConfig (serverID, ttsType) VALUES (?, ?)').run('g2', 'custom-legacy')
      } finally {
        db.close()
      }

      assert.deepEqual(unmappedTTSTypes(dbPath, ['google', 'wave']), [{ serverID: 'g2', ttsType: 'custom-legacy' }])
      assert.deepEqual(unmappedTTSTypes(join(tempDir, 'missing.db'), ['google']), [])
    })
  })
})

describe('Migration backup/restore & asset layout/plan', () => {
  it('backs up, validates, detects tampering, and restores database, files, directories, and absent paths', async () => {
    await withTempDir((tempDir) =>
      withCwd(tempDir, async () => {
        const dbPath = join('data', 'test.db')
        mkdirSync('data', { recursive: true })
        const db = new Database(dbPath)
        try {
          db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items VALUES (1, 'v1')")
        } finally {
          db.close()
        }

        mkdirSync(join('assets', 'discord'), { recursive: true })
        writeFileSync(join('assets', 'discord', 'u1.json'), '{"provider":"xai"}')
        writeFileSync('note.txt', 'original')

        const backupDir = await backup({
          database: dbPath,
          dirs: ['assets'],
          files: ['note.txt', 'absent.txt'],
          baseDir: 'backup',
          reason: 'migrate',
          dataVersion: 3
        })

        const check = readBackup(backupDir)
        assert.deepEqual(check.problems, [])
        assert.equal(check.manifest?.dataVersion, 3)

        // Mutate live files & add extra file in backed-up dir + create previously absent file
        writeFileSync('note.txt', 'mutated')
        writeFileSync('absent.txt', 'should be deleted on restore')
        writeFileSync(join('assets', 'discord', 'extra.json'), '{}')

        const restored = await restore(backupDir, { baseDir: 'backup-restore', dataVersion: 3 })
        assert.equal(readFileSync('note.txt', 'utf-8'), 'original')
        assert.equal(existsSync('absent.txt'), false)
        assert.equal(existsSync(join('assets', 'discord', 'extra.json')), false)
        assert.equal(existsSync(restored.replaced), true)

        // Tampering with backup file causes readBackup to report sha256 mismatch
        writeFileSync(join(backupDir, 'note.txt'), 'tampered')
        const tampered = readBackup(backupDir)
        assert.equal(
          tampered.problems.some((p) => p.includes('sha256')),
          true
        )
      })
    )
  })

  it('plans v1 -> v2 asset conversions, checks layout conflicts, and moves legacy assets into assets/discord/', async () => {
    await withTempDir((tempDir) =>
      withCwd(tempDir, () => {
        mkdirSync('assets', { recursive: true })
        writeFileSync(join('assets', 'u1.json'), '{"use_wave_tts":true,"voice":"en-US-Wavenet-A","lang":"en-US","join":"hi"}')
        writeFileSync(join('assets', 'u2.json'), '{"use_wave_tts":true,"lang":"en-US","join":"hi"}')
        writeFileSync(join('assets', 'u3_join.wav'), 'RIFF')
        writeFileSync(join('assets', 'readme.txt'), 'keep')

        assert.deepEqual(legacyMemberFiles(), ['u1.json', 'u2.json', 'u3_join.wav'])
        assert.deepEqual(unmovedFiles(), [join('assets', 'readme.txt')])
        assert.deepEqual(layoutProblems(), [])
        assert.equal(preflightData({ kind: 'ok', version: 1 }), true)

        const { pending, invalid } = planAssets(['u1.json', 'u2.json'], 1, false)
        assert.deepEqual(invalid, [])
        assert.equal(pending.length, 2)
        assert.equal(pending[0].config.provider, 'google-cloud')
        assert.equal('use_wave_tts' in pending[0].config, false)
        // use_wave_tts without voice falls back to google-translate
        assert.equal(pending[1].config.provider, 'google-translate')

        const moved = moveToDiscordDir()
        assert.deepEqual(moved.failed, [])
        assert.deepEqual(moved.moved, ['u1.json', 'u2.json', 'u3_join.wav'])
        assert.deepEqual(scopeDirs(), ['discord'])
        assert.equal(existsSync(join('assets', 'readme.txt')), true)

        // Conflict detection when a file exists in both assets/ and assets/discord/
        writeFileSync(join('assets', 'u1.json'), '{}')
        assert.equal(layoutProblems().length, 1)
      })
    )
  })
})

describe('Config/Upgrade to configVersion 6.2', () => {
  it('compares versions and upgrades legacy configs to 6.2 while preserving existing user fields and populating defaults', () => {
    assert.equal(compareVersion(undefined), 'older')
    assert.equal(compareVersion(5), 'older')
    assert.equal(compareVersion(6), 'older')
    assert.equal(compareVersion(6.1), 'older')
    assert.equal(compareVersion(CONFIG_VERSION), 'same')
    assert.equal(compareVersion(7), 'newer')

    // Legacy v1-style config (TOKEN, admins, googleAPIKey, Debug)
    const legacy = migrateConfig({
      // biome-ignore lint/style/useNamingConvention: legacy config key
      TOKEN: 'discord-legacy-token',
      admins: ['admin-1'],
      googleAPIKey: 'g-key-legacy',
      // biome-ignore lint/style/useNamingConvention: legacy config key
      Debug: true,
      systemVoice: { provider: 'google-cloud', lang: 'zh-TW', voice: 'cmn-TW-Wavenet-A' }
    })
    assert.deepEqual(legacy.problems, [])
    assert.equal(legacy.platform.discord.enabled, true)
    assert.equal(legacy.platform.discord.botToken, 'discord-legacy-token')
    assert.deepEqual(legacy.platform.discord.admins, ['admin-1'])
    assert.deepEqual(legacy.tts.providers, { 'google-cloud': { apiKey: 'g-key-legacy' }, xai: { apiKey: '' }, openrouter: { apiKey: '', instructions: '' } })
    assert.deepEqual(legacy.tts.systemVoice, { provider: 'google-cloud', lang: 'zh-TW', voice: 'cmn-TW-Wavenet-A' })
    assert.equal(legacy.debug, true)
    assert.equal(legacy.sqlite.databaseUrl, 'file:./prisma/voice-log.db')

    // v6 config with Fluxer & OpenRouter fields + malformed Fluxer entry reporting
    const v6 = migrateConfig({
      configVersion: 6,
      platform: {
        discord: { enabled: false, botToken: '', applicationID: '', publicKey: '', admins: [] },
        fluxer: [{ id: 'main', enabled: true, origin: 'https://fluxer.app', botToken: 'f-tok', admins: ['u1'], voice: true }, 'not-an-object']
      },
      tts: {
        providers: {
          openrouterTTS: { apiKey: 'sk-or-1', instructions: 'be brief' },
          xaiTTS: { apiKey: 'xai-1' }
        }
      },
      sqlite: { databaseUrl: 'file:./custom.db' }
    })
    assert.equal(v6.platform.discord.enabled, false)
    assert.equal(v6.platform.fluxer.length, 1)
    assert.equal(v6.platform.fluxer[0].voice, true)
    assert.deepEqual(v6.tts.providers, { 'google-cloud': { apiKey: '' }, xai: { apiKey: 'xai-1' }, openrouter: { apiKey: 'sk-or-1', instructions: 'be brief' } })
    assert.equal(v6.sqlite.databaseUrl, 'file:./custom.db')
    assert.equal(
      v6.problems.some((p) => p.includes('platform.fluxer[1] must be an object')),
      true
    )
  })

  it('takes each provider setting from any older key, ignoring empty sources and accepting equal ones', () => {
    // [config, resulting google-cloud, xai and openrouter apiKey and openrouter instructions]
    const cases: [RawTTSConfig, string, string, string, string][] = [
      [{ googleTTS: { apiKey: 'g' }, xaiTTS: { apiKey: 'x' } }, 'g', 'x', '', ''],
      [{ googleAPIKey: 'g', tts: { providers: { 'google-cloud': { apiKey: '' }, googleTTS: { apiKey: '' } } } }, 'g', '', '', ''],
      [{ googleAPIKey: 'g', googleTTS: { apiKey: 'g' }, tts: { providers: { googleTTS: { apiKey: 'g' }, 'google-cloud': { apiKey: 'g' } } } }, 'g', '', '', ''],
      [{ tts: { providers: { xai: { apiKey: 'x' }, xaiTTS: { apiKey: '' }, openrouter: {}, openrouterTTS: { apiKey: 'o', instructions: 'i' } } } }, '', 'x', 'o', 'i']
    ]
    for (const [raw, google, xai, openrouter, instructions] of cases) {
      const { tts, problems } = mergeTTS(raw)
      assert.deepEqual(problems, [])
      assert.deepEqual(tts.providers, { 'google-cloud': { apiKey: google }, xai: { apiKey: xai }, openrouter: { apiKey: openrouter, instructions } })
    }
  })

  it('reports sources with different values by path, all at once and without the values', () => {
    // [config, the paths of each conflict]
    const cases: [RawTTSConfig, string[][]][] = [
      [
        { tts: { providers: { googleTTS: { apiKey: 'secret-1' }, 'google-cloud': { apiKey: 'secret-2' } } } },
        [['tts.providers.google-cloud.apiKey', 'tts.providers.googleTTS.apiKey']]
      ],
      [{ googleTTS: { apiKey: 'secret-1' }, tts: { providers: { 'google-cloud': { apiKey: 'secret-2' } } } }, [['tts.providers.google-cloud.apiKey', 'googleTTS.apiKey']]],
      [{ googleAPIKey: 'secret-1', tts: { providers: { 'google-cloud': { apiKey: 'secret-2' } } } }, [['tts.providers.google-cloud.apiKey', 'googleAPIKey']]],
      [{ xaiTTS: { apiKey: 'secret-1' }, tts: { providers: { xai: { apiKey: 'secret-2' } } } }, [['tts.providers.xai.apiKey', 'xaiTTS.apiKey']]],
      // Older sources only
      [{ googleAPIKey: 'secret-1', googleTTS: { apiKey: 'secret-2' } }, [['googleTTS.apiKey', 'googleAPIKey']]],
      [{ googleTTS: { apiKey: 'secret-1' }, tts: { providers: { googleTTS: { apiKey: 'secret-2' } } } }, [['tts.providers.googleTTS.apiKey', 'googleTTS.apiKey']]],
      [{ googleAPIKey: 'secret-1', tts: { providers: { googleTTS: { apiKey: 'secret-2' } } } }, [['tts.providers.googleTTS.apiKey', 'googleAPIKey']]],
      [
        { googleAPIKey: 'secret-1', googleTTS: { apiKey: 'secret-2' }, tts: { providers: { googleTTS: { apiKey: 'secret-3' } } } },
        [['tts.providers.googleTTS.apiKey', 'googleTTS.apiKey', 'googleAPIKey']]
      ],
      [{ xaiTTS: { apiKey: 'secret-1' }, tts: { providers: { xaiTTS: { apiKey: 'secret-2' } } } }, [['tts.providers.xaiTTS.apiKey', 'xaiTTS.apiKey']]],
      // Several at once
      [
        {
          tts: {
            providers: {
              xaiTTS: { apiKey: 'secret-1' },
              xai: { apiKey: 'secret-2' },
              openrouterTTS: { apiKey: 'secret-3', instructions: 'secret-4' },
              openrouter: { apiKey: 'secret-5', instructions: 'secret-6' }
            }
          }
        },
        [
          ['tts.providers.xai.apiKey', 'tts.providers.xaiTTS.apiKey'],
          ['tts.providers.openrouter.apiKey', 'tts.providers.openrouterTTS.apiKey'],
          ['tts.providers.openrouter.instructions', 'tts.providers.openrouterTTS.instructions']
        ]
      ]
    ]
    for (const [raw, conflicts] of cases) {
      const problems = migrateConfig(raw).problems.join('; ')
      const expected = conflicts.map((paths) => `${paths.join(' and ')} have different values`).join('; ')
      assert.ok(problems.includes(`${expected}. Update config.json`), problems)
      assert.doesNotMatch(problems, /secret/)
    }
  })

  it('keeps openai-speech entries under their key and rejects unusable ones', () => {
    const type = 'openai-speech'
    const endpoint = 'http://127.0.0.1:8000/v1/audio/speech'
    const { tts, problems } = mergeTTS({
      tts: { providers: { 'f5-tts': { type, endpoint }, 'gpt-sovits': { type, endpoint, model: 'm', apiKey: 'k' } }, systemVoice: { provider: 'f5-tts' } }
    })
    assert.deepEqual(problems, [])
    assert.deepEqual(tts.providers['f5-tts'], { type, endpoint, model: '', apiKey: '' })
    assert.deepEqual(tts.providers['gpt-sovits'], { type, endpoint, model: 'm', apiKey: 'k' })
    assert.equal(tts.systemVoice.provider, 'f5-tts')

    // JSON text, since __proto__ is a key of the object only when parsed
    const entry = JSON.stringify({ type, endpoint, apiKey: 'secret' })
    const invalid: [string, RegExp][] = [
      ...['google-translate', 'google-cloud', 'xai', 'openrouter', 'googleTTS'].map((id): [string, RegExp] => [`{"${id}":${entry}}`, /name of a built-in provider/]),
      ...['__proto__', 'prototype', 'constructor', '', 'a b', 'f5.tts', '語音', 'x'.repeat(65)].map((id): [string, RegExp] => [`{"${id}":${entry}}`, /not a usable provider name/]),
      ...['{}', 'null', '"text"', '{"type":"other","apiKey":"secret"}'].map((value): [string, RegExp] => [`{"f5-tts":${value}}`, /"f5-tts"\]\.type must be "openai-speech"/]),
      [`{"f5-tts":{"type":"${type}","endpoint":"${endpoint}","apikey":"secret"}}`, /"f5-tts"\] has unknown fields: apikey$/],
      [`{"f5-tts":{"type":"${type}"}}`, /needs an endpoint/],
      [`{"f5-tts":{"type":"${type}","endpoint":"${endpoint}","model":1}}`, /must be strings/]
    ]
    for (const [providers, expected] of invalid) {
      const result = mergeTTS({ tts: { providers: JSON.parse(providers) } })
      assert.equal(result.problems.length, 1, providers)
      assert.match(result.problems[0], expected)
      assert.doesNotMatch(result.problems[0], /secret/)
    }
  })

  it('backupConfigFile copies config.json to incremental non-clobbering filenames', async () => {
    await withTempDir((tempDir) =>
      withCwd(tempDir, () => {
        writeFileSync('config.json', '{"configVersion":5}')
        backupConfigFile(5)
        assert.equal(existsSync('config-5.json'), true)
        backupConfigFile(5)
        assert.equal(existsSync('config-5-1.json'), true)
        backupConfigFile(undefined)
        assert.equal(existsSync('config-legacy.json'), true)
      })
    )
  })
})

describe('MongoDB dump preflight & TTS mapping', () => {
  it('maps legacy MongoDB TTS engines and validates NDJSON, array, and malformed dumps', async (t) => {
    assert.equal(MONGO_TTS_PROVIDERS.get('WaveNet'), 'google-cloud')
    assert.equal(MONGO_TTS_PROVIDERS.get('Legacy'), 'google-translate')

    // Stub App.getApp for error logging inside preflightMongoDump
    const appModule = require('../../src/App/App') as typeof import('../../src/App/App')
    t.mock.method(appModule, 'getApp', () => ({ mainLogger: silentLogger() }) as ReturnType<typeof appModule.getApp>)

    await withTempDir((tempDir) => {
      const ndjsonPath = join(tempDir, 'ndjson.json')
      writeFileSync(
        ndjsonPath,
        `${JSON.stringify({ serverID: 'g1', lang: 'en_US', voiceMessageTTS: { enabled: true, type: 'WaveNet' } })}\n${JSON.stringify({ serverID: 'g2' })}\n`
      )
      assert.equal(preflightMongoDump(ndjsonPath), true)

      const arrayPath = join(tempDir, 'array.json')
      writeFileSync(arrayPath, JSON.stringify([{ serverID: 'g3', channelID: 'c3' }]))
      assert.equal(preflightMongoDump(arrayPath), true)

      // Missing serverID, bad field types, malformed JSON, and missing file all return false
      const badIdPath = join(tempDir, 'bad-id.json')
      writeFileSync(badIdPath, JSON.stringify([{ lang: 'en_US' }]))
      assert.equal(preflightMongoDump(badIdPath), false)

      const badTtsPath = join(tempDir, 'bad-tts.json')
      writeFileSync(badTtsPath, JSON.stringify({ serverID: 'g1', voiceMessageTTS: { enabled: 'yes' } }))
      assert.equal(preflightMongoDump(badTtsPath), false)

      const malformedPath = join(tempDir, 'malformed.json')
      writeFileSync(malformedPath, '{not json')
      assert.equal(preflightMongoDump(malformedPath), false)

      assert.equal(preflightMongoDump(join(tempDir, 'missing.json')), false)
    })
  })
})
