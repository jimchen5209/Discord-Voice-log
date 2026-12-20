import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import Database from 'better-sqlite3'
import { createPrisma } from '../../src/Db/Client'
import { DEFAULT_TTS_PROVIDER } from '../../src/Db/ServerConfig'
import { SQLiteCore } from '../../src/Db/SQLiteCore'
import type { GuildKey, PlatformScope } from '../../src/Platform/Scope'
import { makeTempDir, removeTempDir, silentLogger } from '../helpers'

const MIGRATIONS_DIR = resolve(__dirname, '../../../prisma/migrations')

function applyMigrations(dbPath: string) {
  const db = new Database(dbPath)
  try {
    const dirs = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    for (const dir of dirs) {
      const sql = readFileSync(join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf-8')
      db.exec(sql)
    }
  } finally {
    db.close()
  }
}

describe('ServerConfig & VoiceChannel SQLite/Prisma persistence', () => {
  let tempDir: string | undefined
  let core: SQLiteCore | undefined

  afterEach(async () => {
    if (core) {
      await core.close()
      core = undefined
    }
    if (tempDir) {
      removeTempDir(tempDir)
      tempDir = undefined
    }
  })

  it('isolates composite key (platform, instanceId, serverID) across Discord and multiple Fluxer instances', async () => {
    tempDir = makeTempDir()
    const dbPath = join(tempDir, 'nested', 'voice-log.db')
    const prisma = createPrisma(`file:${dbPath}`)
    applyMigrations(dbPath)
    core = new SQLiteCore(prisma, silentLogger())
    const mgr = core.serverConfig

    const sharedGuildId = '1234567890'
    const discordGuild: GuildKey = { platform: 'discord', instanceId: 'default', guildId: sharedGuildId }
    const fluxerMain: GuildKey = { platform: 'fluxer', instanceId: 'main', guildId: sharedGuildId }
    const fluxerSelf: GuildKey = { platform: 'fluxer', instanceId: 'selfhost', guildId: sharedGuildId }

    assert.equal(await mgr.get(discordGuild), null)

    const dCfg = await mgr.getOrCreate(discordGuild)
    const f1Cfg = await mgr.getOrCreate(fluxerMain)
    const f2Cfg = await mgr.getOrCreate(fluxerSelf)

    assert.equal(dCfg.serverID, sharedGuildId)
    assert.equal(dCfg.lang, 'en_US')
    assert.equal(dCfg.voiceMessageTTS.provider, DEFAULT_TTS_PROVIDER)
    assert.equal(f1Cfg.serverID, sharedGuildId)
    assert.equal(f2Cfg.serverID, sharedGuildId)

    await mgr.updateChannel(discordGuild, 'ch-discord')
    await mgr.updateLang(discordGuild, 'zh_TW')
    await mgr.updateChannel(fluxerMain, 'ch-fluxer-main')
    await mgr.updateLang(fluxerMain, 'ja_JP')
    await mgr.updateChannel(fluxerSelf, 'ch-fluxer-self')

    const dRead = await mgr.get(discordGuild)
    const f1Read = await mgr.get(fluxerMain)
    const f2Read = await mgr.get(fluxerSelf)

    assert.equal(dRead?.channelID, 'ch-discord')
    assert.equal(dRead?.lang, 'zh_TW')
    assert.equal(f1Read?.channelID, 'ch-fluxer-main')
    assert.equal(f1Read?.lang, 'ja_JP')
    assert.equal(f2Read?.channelID, 'ch-fluxer-self')
    assert.equal(f2Read?.lang, 'en_US')
  })

  it('persists updateVoiceMessageTTS, updateVoiceFallback, and VoiceChannel lifecycle including { not } filter', async () => {
    tempDir = makeTempDir()
    const dbPath = join(tempDir, 'test.db')
    const prisma = createPrisma(`file:${dbPath}`)
    applyMigrations(dbPath)
    core = new SQLiteCore(prisma, silentLogger())
    const mgr = core.serverConfig

    const discordScope: PlatformScope = { platform: 'discord', instanceId: 'default' }
    const fluxerScope: PlatformScope = { platform: 'fluxer', instanceId: 'main' }
    const guildA: GuildKey = { ...discordScope, guildId: 'g-1' }
    const guildB: GuildKey = { ...fluxerScope, guildId: 'g-1' }

    await mgr.getOrCreate(guildA)
    const updatedTts = await mgr.updateVoiceMessageTTS(guildA, {
      enabled: true,
      messageLang: 'zh_TW',
      provider: 'openrouter',
      voiceLang: 'zh-TW',
      voiceName: 'alloy@openai/gpt-audio'
    })
    assert.equal(updatedTts.voiceMessageTTS.enabled, true)
    assert.equal(updatedTts.voiceMessageTTS.provider, 'openrouter')
    assert.equal(updatedTts.voiceMessageTTS.voiceName, 'alloy@openai/gpt-audio')

    const updatedFb = await mgr.updateVoiceFallback(guildA, {
      enabled: true,
      messageLang: 'ja_JP',
      provider: 'xai',
      voiceLang: 'ja',
      voiceName: 'eve'
    })
    assert.deepEqual(updatedFb.voiceFallback, {
      enabled: true,
      messageLang: 'ja_JP',
      provider: 'xai',
      voiceLang: 'ja',
      voiceName: 'eve'
    })

    // VoiceChannel upsert active / asleep & scope isolation
    await mgr.setVoiceChannel(guildA, 'vc-1', true)
    await mgr.setVoiceChannel(guildA, 'vc-2', false)
    await mgr.setVoiceChannel(guildB, 'vc-1', true)

    assert.deepEqual(await mgr.getActiveVoiceChannels(discordScope), [{ guildId: 'g-1', channelId: 'vc-1' }])
    assert.deepEqual(await mgr.getActiveVoiceChannels(fluxerScope), [{ guildId: 'g-1', channelId: 'vc-1' }])
    assert.deepEqual((await mgr.getVoiceChannels(guildA)).sort(), ['vc-1', 'vc-2'])

    // Upsert vc-2 to active and vc-1 to asleep
    await mgr.setVoiceChannel(guildA, 'vc-2', true)
    await mgr.setVoiceChannel(guildA, 'vc-1', false)
    assert.deepEqual(await mgr.getActiveVoiceChannels(discordScope), [{ guildId: 'g-1', channelId: 'vc-2' }])

    // removeVoiceChannel with { not } keeps only vc-2
    await mgr.setVoiceChannel(guildA, 'vc-3', true)
    await mgr.removeVoiceChannel(guildA, { not: 'vc-2' })
    assert.deepEqual(await mgr.getVoiceChannels(guildA), ['vc-2'])
    // Fluxer scope untouched
    assert.deepEqual(await mgr.getVoiceChannels(guildB), ['vc-1'])

    // removeVoiceChannel without channelId clears all for guildA
    await mgr.removeVoiceChannel(guildA)
    assert.deepEqual(await mgr.getVoiceChannels(guildA), [])
    assert.deepEqual(await mgr.getVoiceChannels(guildB), ['vc-1'])
  })
})
