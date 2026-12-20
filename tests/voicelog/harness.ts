import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ILogObj, Logger } from 'tslog'
import type { App } from '../../src/App/App'
import { Audio } from '../../src/Audio/Audio'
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
import type { MessageView, VoicePresenceChange, VoiceStreamChange } from '../../src/Platform/Views'
import type { VoicePlayback, VoiceSession } from '../../src/Platform/VoicePlayback'
import type { PluginManager } from '../../src/Plugin/Core'
import { Lang } from '../../src/Shared/Lang'
import type { CacheRefresh } from '../../src/VoiceLog/CacheRefresh'
import { VoiceLog } from '../../src/VoiceLog/VoiceLog'
import { makeServerConfig, silentLogger } from '../helpers'

export interface FakeVoiceSessionHandle {
  session: VoiceSession
  enqueued: AudioAsset[]
}

export interface VoiceLogHarnessOptions {
  configs?: Map<string, IServerConfig>
  providers?: TTSProvider[]
  systemVoice?: { systemProvider: string; systemLang: string; systemVoice: string }
  humanCounts?: Map<string, number | undefined>
  canSendEmbeds?: boolean
  voiceAvailable?: boolean
  activeChannels?: { guildId: string; channelId: string }[]
  selfUserId?: string
  cacheDir?: string
  logger?: Logger<ILogObj>
}

export function makeVoiceLogHarness(options: VoiceLogHarnessOptions = {}) {
  const lang = new Lang(silentLogger())
  const logger = options.logger ?? silentLogger()
  const sent: { channel: ChannelRef; embeds: Embed[] }[] = []
  const sessions = new Map<string, FakeVoiceSessionHandle>()
  const savedVoiceChannels = new Map<string, Map<string, boolean>>()
  const configs = options.configs ?? new Map<string, IServerConfig>()
  const destroyed: string[] = []
  const dbCalls: string[] = []

  let onReadyCb: (() => void) | undefined
  let onMessageCb: ((m: MessageView) => void) | undefined
  let onPresenceCb: ((c: VoicePresenceChange) => void) | undefined
  let onStreamCb: ((c: VoiceStreamChange) => void) | undefined
  let onCommandCb: ((r: CommandRequest) => Promise<void>) | undefined

  const playback: VoicePlayback | undefined =
    options.voiceAvailable === false
      ? undefined
      : {
          multiChannel: false,
          joinTimeoutMs: 500,
          connect(guild, channelId) {
            const key = `${guild.guildId}:${channelId}`
            const enqueued: AudioAsset[] = []
            let ready = true
            let current = channelId
            const session: VoiceSession = {
              get channelId() {
                return current
              },
              init: false,
              playback: {
                enqueue(asset: AudioAsset) {
                  enqueued.push(asset)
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
            const handle = { session, enqueued }
            sessions.set(key, handle)
            return session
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
    selfUserId: () => options.selfUserId ?? 'bot-id',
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
      dbCalls.push(`updateChannel:${channelID}`)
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
      dbCalls.push(`set:${channelId}:${active}`)
    },
    async removeVoiceChannel(guild: GuildKey, channelId?: string | { not: string }) {
      dbCalls.push(`remove:${typeof channelId === 'string' ? channelId : JSON.stringify(channelId ?? 'all')}`)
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
      return options.activeChannels ?? []
    }
  } as unknown as DbServerConfigManager

  const providerMap = new Map<string, TTSProvider>()
  for (const p of options.providers ?? []) providerMap.set(p.id, p)
  const cache = new AudioCache({ dir: options.cacheDir ?? join(tmpdir(), 'dvl-unused-cache'), logger })
  const audio = new Audio(
    providerMap,
    { voiceOverwrites: [] } as unknown as PluginManager,
    logger,
    options.systemVoice ?? { systemProvider: 'sys-tts', systemLang: 'en-US', systemVoice: 'sys-voice' },
    cache
  )
  const voiceLog = new VoiceLog(platform, serverConfig, {} as CacheRefresh, { lang, audio } as unknown as App)

  const flushQueue = async () => {
    await (voiceLog as unknown as { queueTail: Promise<unknown> }).queueTail
    // Let fire-and-forget announceMember/speak promises settle
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }

  return {
    voiceLog,
    lang,
    sent,
    sessions,
    configs,
    savedVoiceChannels,
    destroyed,
    dbCalls,
    triggerReady: () => onReadyCb?.(),
    emitMessage: (m: MessageView) => onMessageCb?.(m),
    emitPresence: (c: VoicePresenceChange) => onPresenceCb?.(c),
    emitStream: (c: VoiceStreamChange) => onStreamCb?.(c),
    emitCommand: (r: CommandRequest) => onCommandCb?.(r),
    flushQueue
  }
}
