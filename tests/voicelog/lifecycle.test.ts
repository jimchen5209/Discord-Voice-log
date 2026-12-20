import assert from 'node:assert/strict'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { App } from '../../src/App/App'
import { Audio, type TTSRequest } from '../../src/Audio/Audio'
import type { AudioAsset } from '../../src/Audio/AudioAsset'
import { AudioCache } from '../../src/Audio/AudioCache'
import type { PlaybackQueue } from '../../src/Audio/PlaybackQueue'
import type { TTSProvider } from '../../src/Audio/TTSProvider'
import type { DbServerConfigManager, IServerConfig } from '../../src/Db/ServerConfig'
import { DISCORD_SCOPE } from '../../src/Discord/Mapping'
import type { CommandRequest } from '../../src/Platform/Command'
import type { Embed } from '../../src/Platform/Embed'
import type { PlatformRuntime } from '../../src/Platform/Runtime'
import type { ChannelRef, GuildKey } from '../../src/Platform/Scope'
import type { ChannelView, MemberView, MessageView, VoicePresenceChange, VoiceStreamChange } from '../../src/Platform/Views'
import type { VoicePlayback, VoiceSession } from '../../src/Platform/VoicePlayback'
import type { PluginManager } from '../../src/Plugin/Core'
import { Lang } from '../../src/Shared/Lang'
import type { CacheRefresh } from '../../src/VoiceLog/CacheRefresh'
import { VoiceLog } from '../../src/VoiceLog/VoiceLog'
import { makeServerConfig, silentLogger, withCwd, withTempDir } from '../helpers'

const GUILD: GuildKey = { ...DISCORD_SCOPE, guildId: 'g-life' }

function makeLifecycleHarness(options: { config?: IServerConfig; activeChannels?: { guildId: string; channelId: string }[]; voiceAvailable?: boolean; cacheDir: string }) {
  const lang = new Lang(silentLogger())
  const logger = silentLogger()
  const sent: { channel: ChannelRef; embeds: Embed[] }[] = []
  const spoken: TTSRequest[] = []
  const destroyed: string[] = []
  const dbCalls: string[] = []
  const enqueuedByChannel = new Map<string, AudioAsset[]>()

  let onReadyCb: (() => void) | undefined
  let onMessageCb: ((m: MessageView) => void) | undefined
  let onPresenceCb: ((c: VoicePresenceChange) => void) | undefined
  let onStreamCb: ((c: VoiceStreamChange) => void) | undefined
  let onCommandCb: ((r: CommandRequest) => Promise<void>) | undefined

  const savedChannels = new Map<string, boolean>()
  const cfg = options.config ?? makeServerConfig(GUILD.guildId)

  const playback: VoicePlayback | undefined =
    options.voiceAvailable === false
      ? undefined
      : {
          multiChannel: false,
          joinTimeoutMs: 500,
          connect(_guild, channelId) {
            let current = channelId
            let ready = true
            const list = enqueuedByChannel.get(channelId) ?? []
            enqueuedByChannel.set(channelId, list)
            const session: VoiceSession = {
              get channelId() {
                return current
              },
              init: false,
              playback: {
                enqueue(asset: AudioAsset) {
                  list.push(asset)
                }
              } as unknown as PlaybackQueue,
              isReady: () => ready,
              switchChannel(next: string) {
                current = next
              },
              destroy() {
                ready = false
                destroyed.push(current)
              }
            }
            return session
          },
          adoptExisting: () => undefined,
          humanCount: () => 2
        }

  const platform: PlatformRuntime = {
    scope: DISCORD_SCOPE,
    logger,
    text: {
      canSendEmbeds: () => true,
      async send(channel, embeds) {
        sent.push({ channel, embeds })
        return { ok: true }
      }
    },
    voice: playback,
    selfUserId: () => 'bot-self',
    onReady: (h) => {
      onReadyCb = h
    },
    onMessage: (h) => {
      onMessageCb = h
    },
    onVoicePresence: (h) => {
      onPresenceCb = h
    },
    onVoiceStream: (h) => {
      onStreamCb = h
    },
    onCommand: (h) => {
      onCommandCb = h
    },
    start: async () => undefined,
    stop: async () => undefined
  }

  const serverConfig = {
    async get() {
      return cfg
    },
    async getOrCreate() {
      return cfg
    },
    async updateChannel(_g: GuildKey, channelID: string) {
      cfg.channelID = channelID
      dbCalls.push(`updateChannel:${channelID}`)
    },
    async setVoiceChannel(_g: GuildKey, channelId: string, active: boolean) {
      savedChannels.set(channelId, active)
      dbCalls.push(`set:${channelId}:${active}`)
    },
    async removeVoiceChannel(_g: GuildKey, channelId?: string | { not: string }) {
      dbCalls.push(`remove:${typeof channelId === 'string' ? channelId : JSON.stringify(channelId ?? 'all')}`)
      if (typeof channelId === 'string') savedChannels.delete(channelId)
    },
    async getVoiceChannels() {
      return [...savedChannels.keys()]
    },
    async getActiveVoiceChannels() {
      return options.activeChannels ?? []
    }
  } as unknown as DbServerConfigManager

  const provider: TTSProvider = {
    id: 'mock-tts',
    format: 'pcm',
    usesVoice: true,
    unavailableReason: () => undefined,
    synthesize: async (text, l, voice) => {
      spoken.push({ provider: 'mock-tts', text, lang: l, voice })
      return { ok: true, audio: new Uint8Array([1, 2, 3, 4]) }
    }
  }

  const cache = new AudioCache({ dir: options.cacheDir, logger })
  const audio = new Audio(
    new Map([[provider.id, provider]]),
    { voiceOverwrites: [] } as unknown as PluginManager,
    logger,
    { systemProvider: 'mock-tts', systemLang: 'en-US', systemVoice: 'v1' },
    cache
  )
  const voiceLog = new VoiceLog(platform, serverConfig, {} as CacheRefresh, { lang, audio } as unknown as App)

  const flush = async () => {
    await (voiceLog as unknown as { queueTail: Promise<unknown> }).queueTail
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }

  return {
    voiceLog,
    sent,
    spoken,
    destroyed,
    dbCalls,
    savedChannels,
    enqueuedByChannel,
    triggerReady: () => onReadyCb?.(),
    emitMessage: (m: MessageView) => onMessageCb?.(m),
    emitPresence: (c: VoicePresenceChange) => onPresenceCb?.(c),
    emitStream: (c: VoiceStreamChange) => onStreamCb?.(c),
    emitCommand: (r: CommandRequest) => onCommandCb?.(r),
    flush
  }
}

describe('VoiceLog lifecycle and event dispatch', () => {
  it('start() creates asset directory, reconnects persisted active voice channels, and end() tears down sessions', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      const h = makeLifecycleHarness({
        cacheDir,
        activeChannels: [{ guildId: GUILD.guildId, channelId: 'vc-1' }]
      })
      const noVoice = makeLifecycleHarness({
        cacheDir,
        voiceAvailable: false,
        activeChannels: [{ guildId: GUILD.guildId, channelId: 'vc-2' }]
      })

      await withCwd(tempDir, async () => {
        await h.voiceLog.start()
        assert.equal(existsSync(join(tempDir, 'assets', 'discord')), true)
        assert.ok(h.voiceLog.voice.voiceIn(GUILD, 'vc-1'))

        await h.voiceLog.end()
        assert.equal(h.voiceLog.voice.voiceIn(GUILD, 'vc-1'), undefined)
        assert.deepEqual(h.destroyed, ['vc-1'])

        // When voice is unavailable, start() creates asset dir and skips reconnect cleanly
        await noVoice.voiceLog.start()
        assert.equal(noVoice.voiceLog.voice.available, false)
      })
    })
  })

  it('onVoicePresence dispatches join, leave, switch, connection_added/removed, and bot self-move', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      const cfg = makeServerConfig(GUILD.guildId, {
        voiceFallback: { enabled: true, messageLang: 'en_US', provider: 'mock-tts', voiceLang: 'en-US', voiceName: 'v1' }
      })
      const h = makeLifecycleHarness({ cacheDir, config: cfg })

      await withCwd(tempDir, async () => {
        await h.voiceLog.voice.join(GUILD, 'vc-1', true)

        const member: MemberView = { scope: GUILD, userId: 'u1', username: 'alice', displayName: 'Alice' }
        const ch1: ChannelView = { scope: GUILD, channelId: 'vc-1', name: 'Room 1' }
        const ch2: ChannelView = { scope: GUILD, channelId: 'vc-2', name: 'Room 2' }

        // Join, switch, leave
        h.emitPresence({ member, guildName: 'G', entered: ch1 })
        h.emitPresence({ member, guildName: 'G', left: ch1, entered: ch2 })
        h.emitPresence({ member, guildName: 'G', left: ch1 })
        // Multi-connection join (othersInEntered = true -> connection_added)
        h.emitPresence({ member, guildName: 'G', entered: ch1, connection: { id: 'c2', mobile: true, othersInEntered: true } })
        await h.flush()

        assert.equal(h.sent.length, 4)
        assert.equal(h.sent[0].embeds[0].color, 4289797) // join
        assert.equal(h.sent[1].embeds[0].color, 10448150) // move
        assert.equal(h.sent[2].embeds[0].color, 8454161) // leave
        assert.equal(h.sent[3].embeds[0].color, 4289797) // join with connection footer
        assert.equal(h.spoken.length >= 3, true)

        // Bot itself moved by moderator -> removes old channel and marks new channel asleep
        const botMember: MemberView = { scope: GUILD, userId: 'bot-self', username: 'bot', displayName: 'Bot' }
        h.emitPresence({ member: botMember, guildName: 'G', left: ch1, entered: ch2 })
        await h.flush()
        assert.equal(h.dbCalls.includes('remove:vc-1'), true)
        assert.equal(h.dbCalls.includes('set:vc-2:false'), true)
        assert.equal(h.sent.length, 4)
      })
    })
  })

  it('onMessage suppresses repeated speaker prefix within 5s, resets on voice event, and reports unknown provider', async () => {
    await withTempDir(async (tempDir) => {
      const cacheDir = join(tempDir, 'caches')
      mkdirSync(cacheDir, { recursive: true })
      const cfg = makeServerConfig(GUILD.guildId, {
        voiceMessageTTS: { enabled: true, messageLang: 'en_US', provider: 'mock-tts', voiceLang: 'en-US', voiceName: 'v1' }
      })
      const h = makeLifecycleHarness({ cacheDir, config: cfg })

      await withCwd(tempDir, async () => {
        await h.voiceLog.voice.join(GUILD, 'vc-1', true)

        const baseMsg = (content: string, timestamp: number, authorId = 'u1', authorName = 'Alice'): MessageView => ({
          scope: GUILD,
          channelId: 'vc-1',
          authorId,
          authorName,
          fromSelf: false,
          timestamp,
          content,
          hasPoll: false,
          attachmentCount: 0,
          stickerNames: [],
          forwarded: [],
          channelMentions: [],
          roleMentions: [],
          userMentions: []
        })

        // First message includes author name; second within 5s is continuous (no author prefix)
        await h.emitMessage(baseMsg('first hello', 10_000))
        await h.emitMessage(baseMsg('second line', 12_000))
        // Empty message from self is skipped
        await h.emitMessage({ ...baseMsg('ignored', 12_500), fromSelf: true })
        await h.flush()

        assert.equal(h.spoken.length, 2)
        assert.match(h.spoken[0].text, /Alice/)
        assert.equal(h.spoken[1].text, 'second line')

        // Voice stream event resets continuous speaker -> next message within 5s includes author name again
        h.emitStream({
          member: { scope: GUILD, userId: 'u2', username: 'bob', displayName: 'Bob' },
          guildName: 'G',
          channel: { scope: GUILD, channelId: 'vc-1', name: 'Room 1' },
          streaming: true
        })
        await h.emitMessage(baseMsg('after stream', 13_000))
        await h.flush()
        assert.equal(h.spoken.length, 3)
        assert.match(h.spoken[2].text, /Alice/)

        // Unknown TTS provider reports error embed via ttsObserver
        cfg.voiceMessageTTS.provider = 'missing-provider'
        await h.emitMessage(baseMsg('should fail', 20_000))
        await h.flush()
        const errorEmbed = h.sent.at(-1)?.embeds[0]
        assert.equal(errorEmbed?.title, 'Error')
        assert.match(errorEmbed?.description ?? '', /Unknown TTS provider: missing-provider/)

        // Command callback wired in constructor routes log.unset cleanly
        const replies: Embed[][] = []
        await h.emitCommand({
          name: 'log.unset',
          guild: GUILD,
          channelId: 'log-ch',
          operator: { scope: GUILD, userId: 'u1', username: 'alice', displayName: 'Alice' },
          access: { manageMessages: true, botAdmin: false },
          options: undefined,
          operatorVoiceChannels: () => [],
          reply: {
            async send(embeds) {
              replies.push(embeds)
              return { edit: async () => undefined }
            }
          }
        })
        assert.equal(replies[0]?.[0]?.title, 'Success')
        assert.equal(cfg.channelID, '')
      })
    })
  })
})
