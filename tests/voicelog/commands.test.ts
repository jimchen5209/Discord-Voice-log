import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { Audio } from '../../src/Audio/Audio'
import type { TTSProvider } from '../../src/Audio/TTSProvider'
import type { DbServerConfigManager, IServerConfig } from '../../src/Db/ServerConfig'
import { DISCORD_SCOPE } from '../../src/Discord/Mapping'
import type { CommandName, CommandReply, CommandRequest } from '../../src/Platform/Command'
import type { Embed } from '../../src/Platform/Embed'
import type { GuildKey } from '../../src/Platform/Scope'
import type { VoiceSession } from '../../src/Platform/VoicePlayback'
import type { PluginManager } from '../../src/Plugin/Core'
import { Lang } from '../../src/Shared/Lang'
import { CacheRefresh } from '../../src/VoiceLog/CacheRefresh'
import { beginCommand, type CommandDeps, requireVoice } from '../../src/VoiceLog/CommandHandlers/Guard'
import { commandJoin } from '../../src/VoiceLog/CommandHandlers/Join'
import { commandLang } from '../../src/VoiceLog/CommandHandlers/Lang'
import { commandLeave } from '../../src/VoiceLog/CommandHandlers/Leave'
import { commandRefreshCache } from '../../src/VoiceLog/CommandHandlers/RefreshCache'
import { commandSetTTS, parseTtsOptions } from '../../src/VoiceLog/CommandHandlers/SetTts'
import { commandSetVoiceLog } from '../../src/VoiceLog/CommandHandlers/SetVoiceLog'
import { commandResetVoiceFallback, commandSetVoiceFallback } from '../../src/VoiceLog/CommandHandlers/VoiceFallback'
import { VoiceLogCommands } from '../../src/VoiceLog/CommandHandlers/VoiceLogCommands'
import { VoiceLogSetStatus } from '../../src/VoiceLog/Text'
import type { VoiceLog } from '../../src/VoiceLog/VoiceLog'
import { makeServerConfig, silentLogger, withCwd, withTempDir } from '../helpers'

const GUILD: GuildKey = { ...DISCORD_SCOPE, guildId: 'g-1' }

function makeConfig(overrides: Partial<IServerConfig> = {}): IServerConfig {
  return makeServerConfig(GUILD.guildId, {
    channelID: 'ch-1',
    voiceMessageTTS: { enabled: false, messageLang: 'en_US', provider: 'ok-tts', voiceLang: 'en-US', voiceName: 'v1' },
    ...overrides
  })
}

function makeReply() {
  const sent: { embeds: Embed[]; isPrivate?: boolean }[] = []
  const edits: Embed[][] = []
  const reply: CommandReply = {
    async send(embeds, options) {
      sent.push({ embeds, isPrivate: options?.private })
      return {
        async edit(nextEmbeds) {
          edits.push(nextEmbeds)
        }
      }
    }
  }
  return { reply, sent, edits }
}

function makeRequest(
  name: CommandName,
  overrides: Partial<Omit<CommandRequest, 'name' | 'reply'>> & { reply?: CommandReply } = {}
): { request: CommandRequest; sent: { embeds: Embed[]; isPrivate?: boolean }[]; edits: Embed[][] } {
  const r = makeReply()
  const request: CommandRequest = {
    name,
    guild: GUILD,
    channelId: 'ch-1',
    operator: { scope: GUILD, userId: 'op-1', username: 'op', displayName: 'Op' },
    access: { manageMessages: true, botAdmin: false },
    options: undefined,
    operatorVoiceChannels: () => ['vc-1'],
    reply: overrides.reply ?? r.reply,
    ...overrides
  }
  return { request, sent: r.sent, edits: r.edits }
}

function makeDeps(
  options: {
    config?: IServerConfig
    voiceAvailable?: boolean
    joinedChannels?: string[]
    joinShouldSucceed?: boolean
    setVoiceLogStatus?: VoiceLogSetStatus
    setVoiceLogThrows?: boolean
    setLangStatus?: VoiceLogSetStatus
    setTtsThrows?: boolean
    setFallbackThrows?: boolean
  } = {}
) {
  const lang = new Lang(silentLogger())
  const cfg = options.config ?? makeConfig()
  const okProvider: TTSProvider = {
    id: 'ok-tts',
    format: 'pcm',
    usesVoice: true,
    unavailableReason: () => undefined,
    synthesize: async () => ({ ok: true, audio: new Uint8Array([1, 2, 3, 4]) })
  }
  const downProvider: TTSProvider = {
    id: 'down-tts',
    format: 'pcm',
    usesVoice: true,
    unavailableReason: () => 'missing key',
    synthesize: async () => ({ ok: false, error: 'down' })
  }
  const audio = new Audio(
    new Map([
      [okProvider.id, okProvider],
      [downProvider.id, downProvider]
    ]),
    { voiceOverwrites: [] } as unknown as PluginManager,
    silentLogger(),
    { systemProvider: 'ok-tts', systemLang: 'en-US', systemVoice: 'sys-v' }
  )

  const calls: string[] = []
  const destroyed: Array<string | undefined> = []
  const joinedChannels = options.joinedChannels ?? []

  const voiceLog = {
    logger: silentLogger(),
    serverConfig: {
      async getOrCreate() {
        return cfg
      }
    } as unknown as DbServerConfigManager,
    voice: {
      available: options.voiceAvailable ?? true,
      voices: () => joinedChannels.map((channelId) => ({ channelId }) as VoiceSession),
      async join(_g: GuildKey, channelId: string) {
        calls.push(`join:${channelId}`)
        return (options.joinShouldSucceed ?? true) ? ({ channelId } as VoiceSession) : undefined
      },
      async destroy(_g: GuildKey, channelId?: string) {
        destroyed.push(channelId)
      }
    },
    text: {
      async setVoiceMessageTTS(_g: GuildKey, next: Partial<IServerConfig['voiceMessageTTS']>) {
        if (options.setTtsThrows) throw new Error('db fail')
        cfg.voiceMessageTTS = { ...cfg.voiceMessageTTS, ...next }
        return cfg.voiceMessageTTS
      },
      async setVoiceFallback(_g: GuildKey, next: Partial<IServerConfig['voiceFallback']>) {
        if (options.setFallbackThrows) throw new Error('db fail')
        cfg.voiceFallback = { ...cfg.voiceFallback, ...next }
        return cfg.voiceFallback
      },
      async setLang(_g: GuildKey, nextLang: string) {
        calls.push(`setLang:${nextLang}`)
        return options.setLangStatus ?? VoiceLogSetStatus.LangSuccess
      },
      async setVoiceLog(_g: GuildKey, channelId: string, nextLang?: string) {
        calls.push(`setVoiceLog:${channelId}:${nextLang ?? ''}`)
        if (options.setVoiceLogThrows) throw new Error('no perm')
        return options.setVoiceLogStatus ?? VoiceLogSetStatus.ChannelSuccess
      },
      async unsetVoiceLog() {
        calls.push('unsetVoiceLog')
      }
    },
    cacheRefresh: {
      refreshCache() {
        calls.push('refreshCache')
      }
    }
  } as unknown as VoiceLog

  const deps: CommandDeps = {
    voiceLog,
    logger: silentLogger(),
    serverConfig: voiceLog.serverConfig,
    lang,
    audio
  }

  return { deps, cfg, calls, destroyed }
}

describe('CommandHandlers Guard & parseTtsOptions', () => {
  it('enforces manageMessages / botAdmin permissions and voice availability', async () => {
    const { deps } = makeDeps({ voiceAvailable: false })

    // No permission for manageMessages command
    const unauth = makeRequest('voice.join', { access: { manageMessages: false, botAdmin: false } })
    assert.equal(await beginCommand(deps, unauth.request, 'manageMessages'), undefined)
    assert.equal(unauth.sent[0].embeds[0].title, 'Error')
    assert.equal(unauth.sent[0].isPrivate, true)

    // manageMessages is NOT enough for admin-only command
    const notAdmin = makeRequest('refresh_cache', { access: { manageMessages: true, botAdmin: false } })
    assert.equal(await beginCommand(deps, notAdmin.request, 'admin'), undefined)
    assert.equal(notAdmin.sent[0].embeds[0].title, 'Error')

    // botAdmin passes both
    const admin = makeRequest('refresh_cache', { access: { manageMessages: false, botAdmin: true } })
    assert.ok(await beginCommand(deps, admin.request, 'admin'))

    // requireVoice rejects when voice unavailable
    assert.equal(await requireVoice(deps, admin.request), false)
    assert.match(admin.sent[0].embeds[0].description ?? '', /not available/)
  })

  it('parseTtsOptions validates unknown options, unknown/unavailable providers, invalid message_lang, and valid options', async () => {
    const { deps } = makeDeps()

    const badOpt = makeRequest('voice.tts')
    assert.equal(await parseTtsOptions(deps, badOpt.request, { type: 'google' }, '/voice tts'), undefined)
    assert.match(badOpt.sent[0].embeds[0].description ?? '', /Unknown option/)

    const badProvider = makeRequest('voice.tts')
    assert.equal(await parseTtsOptions(deps, badProvider.request, { provider: 'nope' }, '/voice tts'), undefined)
    assert.match(badProvider.sent[0].embeds[0].description ?? '', /Unknown provider/)

    const downProvider = makeRequest('voice.tts')
    assert.equal(await parseTtsOptions(deps, downProvider.request, { provider: 'down-tts' }, '/voice tts'), undefined)
    assert.match(downProvider.sent[0].embeds[0].description ?? '', /currently unavailable/)
    assert.equal(downProvider.sent[0].embeds[0].description?.includes('missing key'), false)

    const badLang = makeRequest('voice.tts')
    // biome-ignore lint/style/useNamingConvention: command option name
    assert.equal(await parseTtsOptions(deps, badLang.request, { message_lang: 'xx_YY' }, '/voice tts'), undefined)
    assert.match(badLang.sent[0].embeds[0].description ?? '', /Unknown message_lang/)

    const valid = makeRequest('voice.tts')
    const parsed = await parseTtsOptions(
      deps,
      valid.request,
      {
        enabled: true,
        provider: 'ok-tts',
        // biome-ignore lint/style/useNamingConvention: command option name
        message_lang: 'en_US',
        // biome-ignore lint/style/useNamingConvention: command option name
        voice_lang: 'en-US',
        // biome-ignore lint/style/useNamingConvention: command option name
        voice_name: 'alloy'
      },
      '/voice tts'
    )
    assert.deepEqual(parsed, { enabled: true, provider: 'ok-tts', messageLang: 'en_US', voiceLang: 'en-US', voiceName: 'alloy' })
  })
})

describe('VoiceLog CommandHandlers happy & error paths', () => {
  it('handles SetTts, VoiceFallback set/view/reset, and DB error paths', async () => {
    const { deps, cfg } = makeDeps()

    // SetTts requires at least one option
    const emptyTts = makeRequest('voice.tts')
    await commandSetTTS(deps, emptyTts.request)
    assert.match(emptyTts.sent[0].embeds[0].description ?? '', /at least one option/)

    // SetTts happy path
    const setTts = makeRequest('voice.tts', { options: { enabled: true, provider: 'ok-tts' } })
    await commandSetTTS(deps, setTts.request)
    assert.equal(cfg.voiceMessageTTS.enabled, true)
    assert.equal(setTts.sent[0].embeds[0].color, 4289797)

    // VoiceFallback without options views current config with system defaults
    const viewFb = makeRequest('voice.fallback.set', { options: {} })
    await commandSetVoiceFallback(deps, viewFb.request)
    assert.match(viewFb.sent[0].embeds[0].description ?? '', /ok-tts/)
    assert.match(viewFb.sent[0].embeds[0].description ?? '', /en_US/)

    // VoiceFallback set & reset
    const setFb = makeRequest('voice.fallback.set', { options: { enabled: true, provider: 'ok-tts' } })
    await commandSetVoiceFallback(deps, setFb.request)
    assert.equal(cfg.voiceFallback.enabled, true)
    assert.equal(cfg.voiceFallback.provider, 'ok-tts')

    const resetFb = makeRequest('voice.fallback.reset')
    await commandResetVoiceFallback(deps, resetFb.request)
    assert.equal(cfg.voiceFallback.provider, '')
    assert.equal(cfg.voiceFallback.voiceName, '')

    // DB error paths
    const errDeps = makeDeps({ setTtsThrows: true, setFallbackThrows: true }).deps
    const errTts = makeRequest('voice.tts', { options: { enabled: false } })
    await commandSetTTS(errDeps, errTts.request)
    assert.equal(errTts.sent[0].embeds[0].title, 'Error')

    const errFb = makeRequest('voice.fallback.set', { options: { enabled: false } })
    await commandSetVoiceFallback(errDeps, errFb.request)
    assert.equal(errFb.sent[0].embeds[0].title, 'Error')

    const errReset = makeRequest('voice.fallback.reset')
    await commandResetVoiceFallback(errDeps, errReset.request)
    assert.equal(errReset.sent[0].embeds[0].title, 'Error')
  })

  it('handles Join, Leave, Lang, SetVoiceLog, UnsetVoiceLog, RefreshCache, and VoiceLogCommands routing', async (t) => {
    await t.test('Join handles not-in-channel, already-connected, success, and failure', async () => {
      const notInCh = makeRequest('voice.join', { operatorVoiceChannels: () => [] })
      await commandJoin(makeDeps().deps, notInCh.request)
      assert.equal(notInCh.sent[0].embeds[0].title, 'Error')

      const already = makeRequest('voice.join', { operatorVoiceChannels: () => ['vc-1'] })
      await commandJoin(makeDeps({ joinedChannels: ['vc-1'] }).deps, already.request)
      assert.equal(already.sent[0].embeds[0].title, 'Nothing Changed')

      const joinOk = makeRequest('voice.join', { operatorVoiceChannels: () => ['vc-2'] })
      const joinDeps = makeDeps()
      await commandJoin(joinDeps.deps, joinOk.request)
      assert.equal(joinOk.sent[0].embeds[0].title, 'Success')
      assert.deepEqual(joinDeps.calls, ['join:vc-2'])

      const joinFail = makeRequest('voice.join', { operatorVoiceChannels: () => ['vc-2'] })
      await commandJoin(makeDeps({ joinShouldSucceed: false }).deps, joinFail.request)
      assert.equal(joinFail.sent[0].embeds[0].title, 'Error')
    })

    await t.test('Leave handles not-connected, operator channel, and leave-all', async () => {
      const leaveEmpty = makeRequest('voice.leave')
      await commandLeave(makeDeps({ joinedChannels: [] }).deps, leaveEmpty.request)
      assert.equal(leaveEmpty.sent[0].embeds[0].title, 'Nothing Changed')

      const leaveSpecific = makeDeps({ joinedChannels: ['vc-1', 'vc-2'] })
      const leaveReq = makeRequest('voice.leave', { operatorVoiceChannels: () => ['vc-2'] })
      await commandLeave(leaveSpecific.deps, leaveReq.request)
      assert.deepEqual(leaveSpecific.destroyed, ['vc-2'])
      assert.equal(leaveReq.sent[0].embeds[0].title, 'Success')

      const leaveAll = makeDeps({ joinedChannels: ['vc-1'] })
      await commandLeave(leaveAll.deps, makeRequest('voice.leave', { operatorVoiceChannels: () => [] }).request)
      assert.deepEqual(leaveAll.destroyed, [undefined])
    })

    await t.test('Lang handles success, missing language, and unchanged statuses', async () => {
      for (const [status, title] of [
        [VoiceLogSetStatus.LangSuccess, 'Success'],
        [VoiceLogSetStatus.MissingLang, 'Error'],
        [VoiceLogSetStatus.NotChanged, 'Nothing Changed']
      ] as const) {
        const req = makeRequest('log.language', { options: { language: 'en_US' } })
        await commandLang(makeDeps({ setLangStatus: status }).deps, req.request)
        assert.equal(req.sent[0].embeds[0].title, title)
      }
    })

    await t.test('SetVoiceLog handles channel-only, channel+lang, missing lang, and errors', async () => {
      const setCh = makeRequest('log.set')
      await commandSetVoiceLog(makeDeps({ setVoiceLogStatus: VoiceLogSetStatus.ChannelSuccess }).deps, setCh.request)
      assert.equal(setCh.sent[0].embeds[0].title, 'Success')

      const setAll = makeRequest('log.set', { options: { language: 'en_US' } })
      await commandSetVoiceLog(makeDeps({ setVoiceLogStatus: VoiceLogSetStatus.AllSuccess }).deps, setAll.request)
      assert.equal(setAll.sent[0].embeds.length, 2)

      const setMissLang = makeRequest('log.set', { options: { language: 'bad' } })
      await commandSetVoiceLog(makeDeps({ setVoiceLogStatus: VoiceLogSetStatus.ChannelSuccessMissingLang }).deps, setMissLang.request)
      assert.equal(setMissLang.sent.length, 2)
      assert.equal(setMissLang.sent[0].embeds[0].title, 'Error')
      assert.equal(setMissLang.sent[1].embeds[0].title, 'Success')

      const setErr = makeRequest('log.set')
      await commandSetVoiceLog(makeDeps({ setVoiceLogThrows: true }).deps, setErr.request)
      assert.equal(setErr.sent[0].embeds[0].title, 'Error')
    })

    await t.test('UnsetVoiceLog and RefreshCache route via VoiceLogCommands', async () => {
      const routed = makeDeps()
      const commands = new VoiceLogCommands(routed.deps.voiceLog, routed.deps.lang, routed.deps.audio)
      const unsetReq = makeRequest('log.unset')
      await commands.handle(unsetReq.request)
      assert.equal(unsetReq.sent[0].embeds[0].title, 'Success')

      const refreshReq = makeRequest('refresh_cache', { access: { manageMessages: false, botAdmin: true } })
      await commandRefreshCache(routed.deps, refreshReq.request)
      assert.equal(routed.calls.includes('unsetVoiceLog'), true)
      assert.equal(routed.calls.includes('refreshCache'), true)
    })
  })
})

describe('CacheRefresh', () => {
  it('synthesizes system + member assets, removes unused cache files, and skips concurrent refreshes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await withTempDir(async (tempDir) => {
      mkdirSync(join(tempDir, 'caches'), { recursive: true })
      mkdirSync(join(tempDir, 'assets', 'discord'), { recursive: true })
      writeFileSync(join(tempDir, 'assets', 'discord', 'u1.json'), JSON.stringify({ provider: 'ok-tts', lang: 'en-US', join: 'hi' }))
      writeFileSync(join(tempDir, 'caches', 'stale-unused.pcm'), 'old')
      writeFileSync(join(tempDir, 'caches', 'inflight.pcm.tmp'), 'tmp')

      await withCwd(tempDir, async () => {
        const provider: TTSProvider = {
          id: 'ok-tts',
          format: 'pcm',
          usesVoice: true,
          unavailableReason: () => undefined,
          synthesize: async () => ({ ok: true, audio: new Uint8Array([1, 2, 3, 4]) })
        }
        const audio = new Audio(new Map([[provider.id, provider]]), { voiceOverwrites: [] } as unknown as PluginManager, silentLogger(), {
          systemProvider: 'ok-tts',
          systemLang: 'en-US',
          systemVoice: 'v'
        })
        // Stub synthesize synchronously in memory so CacheRefresh tests never race libuv fs writes or AudioCache eviction timers
        let synthIndex = 0
        audio.synthesize = async () => {
          const name = `./caches/kept-${++synthIndex}.pcm`
          writeFileSync(name, 'pcm')
          return name
        }

        const refresh = new CacheRefresh(silentLogger(), audio)
        const mainReply = makeReply()
        const concurrentReply = makeReply()

        const run = refresh.refreshCache(mainReply.reply)

        // Concurrent invocation while locked is skipped immediately
        await refresh.refreshCache(concurrentReply.reply)
        assert.equal(concurrentReply.sent[0].embeds[0].title, 'Operation skipped')

        // Exactly 3 requests (2 system + 1 member), each awaits one mocked 500 ms timer
        for (let i = 0; i < 3; i++) {
          await new Promise((resolve) => setImmediate(resolve))
          t.mock.timers.tick(500)
        }
        await run

        assert.equal(synthIndex, 3)
        assert.equal(existsSync(join(tempDir, 'caches', 'kept-1.pcm')), true)
        assert.equal(existsSync(join(tempDir, 'caches', 'stale-unused.pcm')), false)
        // .tmp files are never removable by CacheRefresh
        assert.equal(existsSync(join(tempDir, 'caches', 'inflight.pcm.tmp')), true)
        assert.equal(mainReply.edits.at(-1)?.[0].title, '✅ Refresh Caches Done')
      })
    })
  })
})
