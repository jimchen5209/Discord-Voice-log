import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { ILogObj, Logger } from 'tslog'
import type { App } from '../../src/App/App'
import { memberAssetDir, memberConfigFiles, unreadAssetFiles } from '../../src/Audio/AssetPaths'
import { Audio, type TTSRequest } from '../../src/Audio/Audio'
import type { AudioAsset } from '../../src/Audio/AudioAsset'
import { AudioCache } from '../../src/Audio/AudioCache'
import type { PlaybackQueue } from '../../src/Audio/PlaybackQueue'
import type { TTSProvider } from '../../src/Audio/TTSProvider'
import type { DbServerConfigManager, IServerConfig } from '../../src/Db/ServerConfig'
import { DISCORD_SCOPE } from '../../src/Discord/Mapping'
import type { Embed } from '../../src/Platform/Embed'
import type { PlatformRuntime } from '../../src/Platform/Runtime'
import type { ChannelRef, GuildKey } from '../../src/Platform/Scope'
import type { ChannelView, MemberView, MessageView, VoiceStreamChange } from '../../src/Platform/Views'
import type { VoicePlayback, VoiceSession } from '../../src/Platform/VoicePlayback'
import type { PluginManager } from '../../src/Plugin/Core'
import { Lang } from '../../src/Shared/Lang'
import type { CacheRefresh } from '../../src/VoiceLog/CacheRefresh'
import { genVoiceLogEmbed } from '../../src/VoiceLog/Embeds'
import { parseMessage } from '../../src/VoiceLog/MessageText'
import { VoiceLogSetStatus } from '../../src/VoiceLog/Text'
import { VoiceLog } from '../../src/VoiceLog/VoiceLog'
import { makeServerConfig, silentLogger, withCwd, withTempDir } from '../helpers'

const GUILD_A: GuildKey = { ...DISCORD_SCOPE, guildId: 'guild-a' }
const GUILD_B: GuildKey = { ...DISCORD_SCOPE, guildId: 'guild-b' }

function makeFakeSession(initialChannelId: string) {
  const enqueued: AudioAsset[] = []
  let ready = true
  let currentChannelId = initialChannelId
  const session: VoiceSession = {
    get channelId() {
      return currentChannelId
    },
    init: false,
    playback: {
      enqueue(asset: AudioAsset) {
        enqueued.push(asset)
      }
    } as unknown as PlaybackQueue,
    isReady: () => ready,
    switchChannel(next: string) {
      currentChannelId = next
    },
    destroy() {
      ready = false
    }
  }
  return { session, enqueued }
}

function makeHarness(options: {
  configs?: Map<string, IServerConfig>
  providers?: TTSProvider[]
  humanCounts?: Map<string, number | undefined>
  canSendEmbeds?: boolean
  cacheDir?: string
  logger?: Logger<ILogObj>
}) {
  const lang = new Lang(silentLogger())
  const logger = options.logger ?? silentLogger()
  const sent: { channel: ChannelRef; embeds: Embed[] }[] = []
  const sessions = new Map<string, ReturnType<typeof makeFakeSession>>()
  const savedVoiceChannels = new Map<string, Map<string, boolean>>()
  const configs = options.configs ?? new Map<string, IServerConfig>()

  let onStreamCb: ((c: VoiceStreamChange) => void) | undefined

  const playback: VoicePlayback = {
    multiChannel: false,
    joinTimeoutMs: 500,
    connect(guild, channelId) {
      const key = `${guild.guildId}:${channelId}`
      const created = makeFakeSession(channelId)
      sessions.set(key, created)
      return created.session
    },
    adoptExisting: () => undefined,
    humanCount: (ch) => (options.humanCounts?.has(ch.channelId) ? options.humanCounts.get(ch.channelId) : 1)
  }

  const platform: PlatformRuntime = {
    scope: DISCORD_SCOPE,
    logger,
    text: {
      canSendEmbeds: () => options.canSendEmbeds ?? true,
      async send(channel, embeds) {
        sent.push({ channel, embeds })
        return { ok: true }
      }
    },
    voice: playback,
    selfUserId: () => 'bot-id',
    onReady: () => undefined,
    onMessage: () => undefined,
    onVoicePresence: () => undefined,
    onVoiceStream: (h) => {
      onStreamCb = h
    },
    onCommand: () => undefined,
    start: async () => undefined,
    stop: async () => undefined
  }

  const serverConfig = {
    async get(guild: GuildKey) {
      return configs.get(guild.guildId) ?? null
    },
    async getOrCreate(guild: GuildKey) {
      const existing = configs.get(guild.guildId)
      if (existing) return existing
      const created = makeServerConfig(guild.guildId, { channelID: '' })
      configs.set(guild.guildId, created)
      return created
    },
    async updateChannel(guild: GuildKey, channelID: string) {
      const cfg = await serverConfig.getOrCreate(guild)
      cfg.channelID = channelID
    },
    async updateLang(guild: GuildKey, nextLang: string) {
      const cfg = await serverConfig.getOrCreate(guild)
      cfg.lang = nextLang
    },
    async updateVoiceMessageTTS(guild: GuildKey, next: IServerConfig['voiceMessageTTS']) {
      const cfg = await serverConfig.getOrCreate(guild)
      cfg.voiceMessageTTS = next
    },
    async updateVoiceFallback(guild: GuildKey, next: IServerConfig['voiceFallback']) {
      const cfg = await serverConfig.getOrCreate(guild)
      cfg.voiceFallback = next
    },
    async setVoiceChannel(guild: GuildKey, channelId: string, active: boolean) {
      const channels = savedVoiceChannels.get(guild.guildId) ?? new Map<string, boolean>()
      channels.set(channelId, active)
      savedVoiceChannels.set(guild.guildId, channels)
    },
    async removeVoiceChannel(guild: GuildKey, channelId?: string | { not: string }) {
      const channels = savedVoiceChannels.get(guild.guildId)
      if (!channels) return
      if (channelId === undefined) channels.clear()
      else if (typeof channelId === 'string') channels.delete(channelId)
      else {
        for (const id of [...channels.keys()]) {
          if (id !== channelId.not) channels.delete(id)
        }
      }
    },
    async getVoiceChannels(guild: GuildKey) {
      return [...(savedVoiceChannels.get(guild.guildId)?.keys() ?? [])]
    },
    async getActiveVoiceChannels() {
      return []
    }
  } as unknown as DbServerConfigManager

  const providerMap = new Map<string, TTSProvider>()
  for (const p of options.providers ?? []) providerMap.set(p.id, p)
  const cache = new AudioCache({ dir: options.cacheDir ?? join(tmpdir(), 'dvl-unused-cache'), logger })
  const audio = new Audio(
    providerMap,
    { voiceOverwrites: [] } as unknown as PluginManager,
    logger,
    { systemProvider: 'sys-tts', systemLang: 'en-US', systemVoice: 'sys-voice' },
    cache
  )
  const app = { lang, audio } as unknown as App
  const voiceLog = new VoiceLog(platform, serverConfig, {} as CacheRefresh, app)

  const flushQueue = async () => {
    await (voiceLog as unknown as { queueTail: Promise<unknown> }).queueTail
    // Let fire-and-forget announceMember/speak promises settle
    await new Promise((resolve) => setImmediate(resolve))
  }

  return {
    voiceLog,
    lang,
    sent,
    sessions,
    configs,
    savedVoiceChannels,
    emitStream: (c: VoiceStreamChange) => onStreamCb?.(c),
    flushQueue
  }
}

describe('VoiceLog TTS Error Deduplication (#554)', () => {
  it('deduplicates consecutive identical errors per (channel, provider), isolates channels/providers, and resets on live success', () => {
    const { voiceLog, sent } = makeHarness({})
    const obsCh1 = voiceLog.ttsObserver(GUILD_A, 'vc-1')
    const obsCh2 = voiceLog.ttsObserver(GUILD_A, 'vc-2')

    // First error sends embed with Provider, Lang, Voice, Text fields
    obsCh1({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Hello world', error: '401: bad key <redacted>' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].channel.channelId, 'vc-1')
    assert.equal(sent[0].embeds[0].title, 'Error')
    assert.equal(sent[0].embeds[0].description, '401: bad key <redacted>')
    assert.deepEqual(sent[0].embeds[0].fields, [
      { name: 'Provider', value: 'openrouter' },
      { name: 'Lang', value: 'en-US' },
      { name: 'Voice', value: 'alloy@m' },
      { name: 'Text', value: 'Hello world' }
    ])

    // Identical error on same (channel, provider) is suppressed
    obsCh1({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Second text', error: '401: bad key <redacted>' })
    assert.equal(sent.length, 1)

    // Different error message on same (channel, provider) sends
    obsCh1({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Third', error: '429: rate limited' })
    assert.equal(sent.length, 2)

    // Different provider on same channel sends
    obsCh1({ provider: 'xai', lang: '', voice: '', text: 'x'.repeat(505), error: '429: rate limited' })
    assert.equal(sent.length, 3)
    assert.deepEqual(sent[2].embeds[0].fields, [
      { name: 'Provider', value: 'xai' },
      { name: 'Lang', value: '-' },
      { name: 'Voice', value: '-' },
      { name: 'Text', value: `${'x'.repeat(500)}…` }
    ])

    // Different channel with same provider & error sends
    obsCh2({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Other channel', error: '429: rate limited' })
    assert.equal(sent.length, 4)
    assert.equal(sent[3].channel.channelId, 'vc-2')

    // Live success on (vc-1, openrouter) resets dedup state for that pair only
    obsCh1({ provider: 'openrouter' })
    obsCh1({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Recurred', error: '429: rate limited' })
    assert.equal(sent.length, 5)
    // vc-2 was not reset, so repeating the same error there is still suppressed
    obsCh2({ provider: 'openrouter', lang: 'en-US', voice: 'alloy@m', text: 'Still suppressed', error: '429: rate limited' })
    assert.equal(sent.length, 5)
  })
})

describe('Stream Notifications, Voice Fallback, AssetPaths, MessageText & VoiceLogText (#549)', () => {
  it('generates stream_start / stream_end embeds and announces stream changes with _stream_start.wav / _stream_end.wav', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      mkdirSync(join(tempDir, 'assets', 'discord'), { recursive: true })
      writeFileSync(join(tempDir, 'assets', 'discord', 'u1_stream_start.wav'), 'RIFF')
      writeFileSync(join(tempDir, 'assets', 'discord', 'u1_stream_end.wav'), 'RIFF')

      const harness = makeHarness({ configs: new Map([[GUILD_A.guildId, makeServerConfig(GUILD_A.guildId)]]), cacheDir })
      const member: MemberView = { scope: GUILD_A, userId: 'u1', username: 'alice', displayName: 'Alice' }
      const channel: ChannelView = { scope: GUILD_A, channelId: 'vc-1', name: 'Lounge' }

      const startEmbed = genVoiceLogEmbed(harness.lang, member, 'en_US', 'stream_start', undefined, channel, { id: 'conn-1', mobile: false })
      const endEmbed = genVoiceLogEmbed(harness.lang, member, 'en_US', 'stream_end', undefined, channel, { id: 'conn-1', mobile: true })
      assert.equal(startEmbed.color, 9520895)
      assert.match(startEmbed.description ?? '', /Lounge/)
      assert.match(startEmbed.footer?.text ?? '', /conn-1/)
      assert.equal(endEmbed.color, 7232394)
      assert.match(endEmbed.description ?? '', /Lounge/)

      await withCwd(tempDir, async () => {
        await harness.voiceLog.voice.join(GUILD_A, 'vc-1')
        harness.emitStream({ member, guildName: 'Guild A', channel, streaming: true })
        harness.emitStream({ member, guildName: 'Guild A', channel, streaming: false })
        await harness.flushQueue()

        assert.equal(harness.sent.length, 2)
        assert.equal(harness.sent[0].embeds[0].color, 9520895)
        assert.equal(harness.sent[1].embeds[0].color, 7232394)
        const session = harness.sessions.get(`${GUILD_A.guildId}:vc-1`)
        assert.ok(session)
        assert.equal(session.enqueued.length, 2)
        assert.match(session.enqueued[0].path, /u1_stream_start\.wav$/)
        assert.match(session.enqueued[1].path, /u1_stream_end\.wav$/)
      })
    })
  })

  it('resolves empty voiceFallback fields from systemVoice and en_US, and deduplicates unavailable provider warnings per guild', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })

      const synthCalls: TTSRequest[] = []
      let unavailable: string | undefined
      const sysProvider: TTSProvider = {
        id: 'sys-tts',
        format: 'pcm',
        usesVoice: true,
        unavailableReason: () => unavailable,
        synthesize: async (text, lang, voice) => {
          synthCalls.push({ provider: 'sys-tts', text, lang, voice })
          return { ok: true, audio: new Uint8Array([1, 2, 3, 4]) }
        }
      }

      const warnings: string[] = []
      const logger = silentLogger()
      logger.attachTransport((logObj) => {
        if (logObj._meta.logLevelName === 'WARN') warnings.push(String(logObj[0]))
      })

      const cfgA = makeServerConfig(GUILD_A.guildId, {
        voiceFallback: { enabled: true, messageLang: '', provider: '', voiceLang: '', voiceName: '' }
      })
      const cfgB = makeServerConfig(GUILD_B.guildId, {
        voiceFallback: { enabled: true, messageLang: '', provider: '', voiceLang: '', voiceName: '' }
      })

      const harness = makeHarness({
        configs: new Map([
          [GUILD_A.guildId, cfgA],
          [GUILD_B.guildId, cfgB]
        ]),
        providers: [sysProvider],
        cacheDir,
        logger
      })

      await withCwd(tempDir, async () => {
        await harness.voiceLog.voice.join(GUILD_A, 'vc-1')
        const memberA: MemberView = { scope: GUILD_A, userId: 'u-no-asset', username: 'bob', displayName: 'Bob' }
        const chA: ChannelView = { scope: GUILD_A, channelId: 'vc-1', name: 'General' }

        // Empty fallback fields use systemVoice + en_US
        harness.emitStream({ member: memberA, guildName: 'Guild A', channel: chA, streaming: true })
        await harness.flushQueue()
        assert.equal(synthCalls.length, 1)
        assert.equal(synthCalls[0].provider, 'sys-tts')
        assert.equal(synthCalls[0].lang, 'en-US')
        assert.equal(synthCalls[0].voice, 'sys-voice')
        assert.match(synthCalls[0].text, /Bob/)

        // Make provider unavailable -> warning logged once per guild
        unavailable = 'missing apiKey'
        harness.emitStream({ member: memberA, guildName: 'Guild A', channel: chA, streaming: false })
        harness.emitStream({ member: memberA, guildName: 'Guild A', channel: chA, streaming: true })
        await harness.flushQueue()
        assert.equal(warnings.length, 1)

        // Different guild logs its own warning once
        await harness.voiceLog.voice.join(GUILD_B, 'vc-2')
        const memberB: MemberView = { scope: GUILD_B, userId: 'u2', username: 'carol', displayName: 'Carol' }
        const chB: ChannelView = { scope: GUILD_B, channelId: 'vc-2', name: 'Room' }
        harness.emitStream({ member: memberB, guildName: 'Guild B', channel: chB, streaming: true })
        await harness.flushQueue()
        assert.equal(warnings.length, 2)
      })
    })
  })

  it('resolves AssetPaths across Discord and Fluxer scopes and detects unread legacy files', async () => {
    assert.equal(memberAssetDir(DISCORD_SCOPE), join('assets', 'discord'))
    assert.equal(memberAssetDir({ platform: 'fluxer', instanceId: 'main' }), join('assets', 'fluxer', 'main'))

    await withTempDir((tempDir) => {
      mkdirSync(join(tempDir, 'assets', 'discord'), { recursive: true })
      mkdirSync(join(tempDir, 'assets', 'fluxer', 'selfhost'), { recursive: true })
      writeFileSync(join(tempDir, 'assets', 'legacy.json'), '{}')
      writeFileSync(join(tempDir, 'assets', 'legacy_join.wav'), 'RIFF')
      writeFileSync(join(tempDir, 'assets', 'readme.txt'), 'ignored')
      writeFileSync(join(tempDir, 'assets', 'discord', '100.json'), '{}')
      writeFileSync(join(tempDir, 'assets', 'fluxer', 'selfhost', '200.json'), '{}')

      return withCwd(tempDir, () => {
        assert.deepEqual(memberConfigFiles(), [join('assets', 'discord', '100.json'), join('assets', 'fluxer', 'selfhost', '200.json')])
        assert.deepEqual(unreadAssetFiles(), [join('assets', 'legacy.json'), join('assets', 'legacy_join.wav')])
      })
    })
  })

  it('MessageText.parseMessage formats text, mentions, emojis, links, attachments, stickers, polls, forwards, and stream requests', () => {
    const lang = new Lang(silentLogger())
    const base: MessageView = {
      scope: GUILD_A,
      channelId: 'vc-1',
      authorId: 'u1',
      authorName: 'Alice',
      fromSelf: false,
      timestamp: 1000,
      content: 'Hi <@u2> in <#c1> for <@&r1> <:wave:123> https://www.example.com/path',
      hasPoll: false,
      attachmentCount: 0,
      stickerNames: [],
      forwarded: [],
      channelMentions: [{ id: 'c1', name: 'general' }],
      roleMentions: [{ id: 'r1', name: 'Mods' }],
      userMentions: [{ id: 'u2', name: 'Bob' }]
    }

    assert.equal(parseMessage(silentLogger(), { ...base, fromSelf: true }, false, 'en_US', lang), '')

    const parsed = parseMessage(silentLogger(), base, false, 'en_US', lang)
    assert.match(parsed, /Alice/)
    assert.match(parsed, /@Bob/)
    assert.match(parsed, /general/)
    assert.match(parsed, /Mods/)
    assert.match(parsed, /wave/)
    assert.match(parsed, /example\.com/)

    const continuous = parseMessage(silentLogger(), { ...base, content: 'second line' }, true, 'en_US', lang)
    assert.equal(continuous, 'second line')

    const rich = parseMessage(silentLogger(), { ...base, content: 'look', attachmentCount: 2, stickerNames: ['cat'], streamRequest: { name: 'Game' } }, false, 'en_US', lang)
    assert.match(rich, /2/)
    assert.match(rich, /cat/)
    assert.match(rich, /Game/)

    const poll = parseMessage(silentLogger(), { ...base, content: '', hasPoll: true }, false, 'en_US', lang)
    assert.match(poll, /poll/i)

    const forwarded = parseMessage(silentLogger(), { ...base, content: '', forwarded: [{ ...base, content: 'inner text', forwarded: [] }] }, false, 'en_US', lang)
    assert.match(forwarded, /inner text/)
  })

  it('VoiceLogText updates channel/lang/TTS/fallback and enforces embed permissions; VoiceLogVoice autoLeaveChannel sleeps on 0 humans', async (t) => {
    await t.test('VoiceLogText enforces permissions and updates config', async () => {
      const noPerm = makeHarness({ canSendEmbeds: false })
      await assert.rejects(() => noPerm.voiceLog.text.setVoiceLog(GUILD_A, 'ch-1'), /Not enough permissions/)

      const harness = makeHarness({})
      assert.equal(await harness.voiceLog.text.setVoiceLog(GUILD_A, 'ch-1', 'en_US'), VoiceLogSetStatus.ChannelSuccess)
      assert.equal(await harness.voiceLog.text.setVoiceLog(GUILD_A, 'ch-1', 'en_US'), VoiceLogSetStatus.NotChanged)
      assert.equal(await harness.voiceLog.text.setVoiceLog(GUILD_A, 'ch-2', 'no_SUCH'), VoiceLogSetStatus.ChannelSuccessMissingLang)
      assert.equal(await harness.voiceLog.text.setLang(GUILD_A, 'zh_TW'), VoiceLogSetStatus.LangSuccess)
      const tts = await harness.voiceLog.text.setVoiceMessageTTS(GUILD_A, { enabled: true })
      assert.equal(tts.enabled, true)
      const fb = await harness.voiceLog.text.setVoiceFallback(GUILD_A, { enabled: true, voiceName: 'v1' })
      assert.equal(fb.enabled, true)
      assert.equal(fb.voiceName, 'v1')
      await harness.voiceLog.text.unsetVoiceLog(GUILD_A)
      assert.equal(harness.configs.get(GUILD_A.guildId)?.channelID, '')
    })

    await t.test('VoiceLogVoice autoLeaveChannel sleeps on 0 humans, keeps active on >0, and skips unknown', async () => {
      const humanCounts = new Map<string, number | undefined>([
        ['vc-empty', 0],
        ['vc-unknown', undefined],
        ['vc-active', 2]
      ])
      const harness = makeHarness({ humanCounts })

      await harness.voiceLog.voice.join(GUILD_A, 'vc-empty', true)
      assert.ok(harness.voiceLog.voice.voiceIn(GUILD_A, 'vc-empty'))
      assert.equal(harness.savedVoiceChannels.get(GUILD_A.guildId)?.get('vc-empty'), true)
      const afterEmpty = await harness.voiceLog.voice.autoLeaveChannel({ scope: GUILD_A, channelId: 'vc-empty', name: 'Empty' }, undefined, GUILD_A)
      assert.deepEqual(afterEmpty, [])
      assert.equal(harness.voiceLog.voice.voiceIn(GUILD_A, 'vc-empty'), undefined)
      assert.equal(harness.savedVoiceChannels.get(GUILD_A.guildId)?.get('vc-empty'), false)

      await harness.voiceLog.voice.join(GUILD_A, 'vc-active', true)
      const afterActive = await harness.voiceLog.voice.autoLeaveChannel(undefined, { scope: GUILD_A, channelId: 'vc-active', name: 'Active' }, GUILD_A)
      assert.deepEqual(afterActive, ['vc-active'])

      const afterUnknown = await harness.voiceLog.voice.autoLeaveChannel(undefined, { scope: GUILD_A, channelId: 'vc-unknown', name: 'Unknown' }, GUILD_A)
      assert.deepEqual(afterUnknown, [])
    })
  })
})
