import { existsSync as exists, mkdirSync as mkDir } from 'node:fs'
import { vsprintf } from 'sprintf-js'
import type { ILogObj, Logger } from 'tslog'
import type { App } from '../App/App'
import { memberAssetDir } from '../Audio/AssetPaths'
import type { Audio, TTSRequest } from '../Audio/Audio'
import type { DbServerConfigManager, IServerConfig } from '../Db/ServerConfig'
import type { PlatformRuntime } from '../Platform/Runtime'
import { type GuildKey, guildKeyString } from '../Platform/Scope'
import type { ChannelView, ConnectionView, MemberView, MessageView, VoicePresenceChange, VoiceStreamChange } from '../Platform/Views'
import type { Lang } from '../Shared/Lang'
import type { CacheRefresh } from './CacheRefresh'
import { DEFAULT_FALLBACK_MESSAGE_LANG } from './CommandHandlers/VoiceFallback'
import { VoiceLogCommands } from './CommandHandlers/VoiceLogCommands'
import { genVoiceLogEmbed } from './Embeds'
import { parseMessage } from './MessageText'
import { VoiceLogText } from './Text'
import { VoiceLogVoice } from './VoiceLogVoice'

function speakerKey(guild: GuildKey, channelId: string) {
  return `${guildKeyString(guild)}:${channelId}`
}

export class VoiceLog {
  private _voice: VoiceLogVoice
  private _cacheRefresh: CacheRefresh
  private _text: VoiceLogText
  private _command: VoiceLogCommands
  private _logger: Logger<ILogObj>
  private textLogger: Logger<ILogObj>
  private _serverConfig: DbServerConfigManager
  private lang: Lang
  private audio: Audio
  private platform: PlatformRuntime
  // Message and join/leave tasks run one at a time in order; a rejected task does not stop the ones after it
  private queueTail: Promise<unknown> = Promise.resolve()
  // Tasks added but not started yet
  private queueLength = 0
  // Keyed by speakerKey: messages read in one voice channel are not continuous with another's
  private continuousUser: { [key: string]: { user: string; timestamp: number } } = {}
  // Keyed by guildKeyString: last unavailable fallback TTS provider warning logged for that guild
  private warnedFallbackProviders = new Map<string, string>()

  constructor(platform: PlatformRuntime, serverConfig: DbServerConfigManager, cacheRefresh: CacheRefresh, app: App) {
    this.platform = platform
    this._logger = platform.logger.getSubLogger({ name: 'VoiceLog' })
    this.lang = app.lang
    this.audio = app.audio
    // Shared by every platform: one refresh at a time over the files of every scope
    this._cacheRefresh = cacheRefresh
    this.textLogger = this._logger.getSubLogger({ name: 'Text' })
    this._serverConfig = serverConfig

    this._voice = new VoiceLogVoice(this, () => platform.voice, app.audio)
    this._text = new VoiceLogText(this, platform.text, app.lang)
    this._command = new VoiceLogCommands(this, app.lang, app.audio)

    platform.onMessage((message) => this.onMessage(message))
    platform.onVoicePresence((change) => this.onVoicePresence(change))
    platform.onVoiceStream((change) => this.onVoiceStream(change))
    platform.onCommand((request) => this._command.handle(request))
    platform.onReady(() => this.start())
  }

  private async onMessage(message: MessageView) {
    const guild = message.scope
    const speaker = speakerKey(guild, message.channelId)
    const data = await this._serverConfig.get(guild)

    if (!data?.voiceMessageTTS.enabled) return

    this.enqueue(async () => {
      const voice = this._voice.voiceIn(guild, message.channelId)
      if (voice) {
        const isContinuous = this.continuousUser[speaker]?.user === message.authorId && message.timestamp - this.continuousUser[speaker]?.timestamp < 5 * 1000
        const text = parseMessage(this.textLogger, message, isContinuous, data.voiceMessageTTS.messageLang, this.lang)

        if (text === '') {
          this._logger.debug('Skipped empty message')
          return
        }

        this._logger.debug(`[User ${message.authorId}] to [Channel ${message.channelId}] ${isContinuous ? '(Continuous)' : ''}: ${text}`)

        const tts = data.voiceMessageTTS
        if (!this.audio.providerIds().includes(tts.provider)) {
          this._logger.error(`Guild ${guild.guildId} uses unknown TTS provider "${tts.provider}", set it again with /voice tts`)
          return
        }
        this.audio.speak(voice.playback, { provider: tts.provider, text, lang: tts.voiceLang, voice: tts.voiceName })
        this.continuousUser[speaker] = {
          user: message.authorId,
          timestamp: message.timestamp
        }
      }
    })
  }

  private onVoicePresence(change: VoicePresenceChange) {
    const { member, guildName, left, entered, connection } = change
    if (member.userId === this.platform.selfUserId()) {
      // The bot was moved: remember the new channel, as if it went to sleep there, unless another session of the
      // bot is in it (that one stays connected)
      if (left && entered) {
        const failed = (error: unknown) => this._logger.error('Failed to save the channel the bot was moved to:', error)
        this._serverConfig.removeVoiceChannel(member.scope, left.channelId).catch(failed)
        if (!this._voice.voiceIn(member.scope, entered.channelId)) this._serverConfig.setVoiceChannel(member.scope, entered.channelId, false).catch(failed)
      }
      return
    }
    if (left && entered) this.onSwitch(member, guildName, entered, left, connection)
    else if (entered) this.onJoin(member, guildName, entered, connection)
    else if (left) this.onLeave(member, guildName, left, connection)
  }

  private onVoiceStream(change: VoiceStreamChange) {
    const { member, guildName, channel, streaming, connection } = change
    if (member.userId === this.platform.selfUserId()) return
    const guild = member.scope
    const action = streaming ? 'started' : 'stopped'
    this.logger.debug(
      `Queue (${this.queueLength + 1}): User ${member.username} (${member.userId}) ${action} streaming in voice channel ${channel.name} (${channel.channelId}) in guild ${guildName} (${guild.guildId})`
    )
    this.enqueue(async () => {
      this.logger.info(
        `User ${member.username} (${member.userId}) ${action} streaming in voice channel ${channel.name} (${channel.channelId}) in guild ${guildName} (${guild.guildId})`
      )
      const data = await this._serverConfig.get(guild)
      const eventType = streaming ? 'stream_start' : 'stream_end'
      if (data && data.channelID !== '') {
        this.platform.text.send({ scope: guild, channelId: data.channelID }, [genVoiceLogEmbed(this.lang, member, data.lang, eventType, undefined, channel, connection)])
      }
      const voice = this._voice.voiceIn(guild, channel.channelId)
      if (voice) {
        const fallbackTts = data ? this.resolveFallbackTts(data, streaming ? 'stream_started' : 'stream_ended', member) : undefined
        this.audio.announceMember(voice.playback, member, eventType, undefined, fallbackTts)
        this.resetContinuousSpeaker(guild, channel.channelId)
      }
    })
  }

  // Builds a TTS fallback request when voiceFallback is enabled; unset fields fall back to config systemVoice and en_US
  private resolveFallbackTts(data: IServerConfig, textKey: string, member: MemberView): TTSRequest | undefined {
    const fallback = data.voiceFallback
    if (!fallback.enabled) return undefined
    const system = this.audio.systemVoice()
    const provider = fallback.provider || system.provider
    const guildKey = guildKeyString(member.scope)
    const reason = this.audio.unavailableReason(provider)
    if (reason) {
      const warning = `${provider}:${reason}`
      if (this.warnedFallbackProviders.get(guildKey) !== warning) {
        this.warnedFallbackProviders.set(guildKey, warning)
        this._logger.warn(`Guild ${data.serverID} uses unavailable fallback TTS provider "${provider}": ${reason}`)
      }
      return undefined
    }
    this.warnedFallbackProviders.delete(guildKey)
    const messageLang = fallback.messageLang || DEFAULT_FALLBACK_MESSAGE_LANG
    const template = this.lang.get(messageLang).display.voice_tts[textKey]
    if (!template) return undefined
    return {
      provider,
      text: vsprintf(template, [member.displayName]),
      lang: fallback.voiceLang || system.lang,
      voice: fallback.voiceName || system.voice
    }
  }

  private async onJoin(member: MemberView, guildName: string, newChannel: ChannelView, connection?: ConnectionView) {
    const guildId = member.scope.guildId
    this.logger.debug(
      `Queue (${this.queueLength + 1}): User ${member.username} (${member.userId}) joined voice channel ${newChannel.name} (${newChannel.channelId}) in guild ${guildName} (${guildId})`
    )
    this.enqueue(async () => {
      this.logger.info(`User ${member.username} (${member.userId}) joined voice channel ${newChannel.name} (${newChannel.channelId}) in guild ${guildName} (${guildId})`)
      await this.publishVoiceEvent(member, undefined, newChannel, 'join', [{ channel: newChannel, type: 'join' }], connection)
    })
  }

  private async onLeave(member: MemberView, guildName: string, oldChannel: ChannelView, connection?: ConnectionView) {
    const guildId = member.scope.guildId
    this.logger.debug(
      `Queue (${this.queueLength + 1}): User ${member.username} (${member.userId}) left voice channel ${oldChannel.name} (${oldChannel.channelId}) in guild ${guildName} (${guildId})`
    )
    this.enqueue(async () => {
      this.logger.info(`User ${member.username} (${member.userId}) left voice channel ${oldChannel.name} (${oldChannel.channelId}) in guild ${guildName} (${guildId})`)
      await this.publishVoiceEvent(member, oldChannel, undefined, 'leave', [{ channel: oldChannel, type: 'left' }], connection)
    })
  }

  private async onSwitch(member: MemberView, guildName: string, newChannel: ChannelView, oldChannel: ChannelView, connection?: ConnectionView) {
    const guildId = member.scope.guildId
    this.logger.debug(
      `Queue (${this.queueLength + 1}): User ${member.username} (${member.userId}) switched voice channel from ${oldChannel.name} (${oldChannel.channelId}) to ${newChannel.name} (${newChannel.channelId}) in guild ${guildName} (${guildId})`
    )
    this.enqueue(async () => {
      this.logger.info(
        `User ${member.username} (${member.userId}) switched voice channel from ${oldChannel.name} (${oldChannel.channelId}) to ${newChannel.name} (${newChannel.channelId}) in guild ${guildName} (${guildId})`
      )
      await this.publishVoiceEvent(
        member,
        oldChannel,
        newChannel,
        'move',
        [
          { channel: oldChannel, type: 'switched_out' },
          { channel: newChannel, type: 'switched_in' }
        ],
        connection
      )
    })
  }

  private resetContinuousSpeaker(guild: GuildKey, channelId: string) {
    this.continuousUser[speakerKey(guild, channelId)] = {
      user: this.platform.selfUserId(),
      timestamp: 0
    }
  }

  // Shared path of join, leave and switch. Each caller keeps its own log text and passes its event types.
  private async publishVoiceEvent(
    member: MemberView,
    oldChannel: ChannelView | undefined,
    newChannel: ChannelView | undefined,
    embedType: string,
    announcements: { channel: ChannelView; type: string }[],
    connection?: ConnectionView
  ) {
    const guild = member.scope
    const present = await this._voice.autoLeaveChannel(oldChannel, newChannel, guild)
    const data = await this._serverConfig.get(guild)

    if (data) {
      if (data.channelID !== '') {
        // Not awaited, as before; a failure is logged by the platform
        this.platform.text.send({ scope: guild, channelId: data.channelID }, [genVoiceLogEmbed(this.lang, member, data.lang, embedType, oldChannel, newChannel, connection)])
      }
    }
    for (const announcement of announcements) {
      const channelId = announcement.channel.channelId
      if (present.includes(channelId)) {
        const voice = this._voice.voiceIn(guild, channelId)
        if (voice) {
          // One more / one less connection of a member already in the channel; falls back to the event itself
          const isOld = announcement.channel === oldChannel
          const others = isOld ? connection?.othersInLeft : connection?.othersInEntered
          const type = others ? (isOld ? 'connection_removed' : 'connection_added') : announcement.type
          const fallbackTts = data ? this.resolveFallbackTts(data, `member_${type}`, member) : undefined
          this.audio.announceMember(voice.playback, member, type, others ? announcement.type : undefined, fallbackTts)
          this.resetContinuousSpeaker(guild, channelId)
        }
      }
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    this.queueLength++
    const run = this.queueTail.then(() => {
      this.queueLength--
      return task()
    })
    this.queueTail = run.catch(() => undefined)
    return run
  }

  public get voice() {
    return this._voice
  }

  public get cacheRefresh() {
    return this._cacheRefresh
  }

  public get text() {
    return this._text
  }

  public get logger() {
    return this._logger
  }

  public get serverConfig() {
    return this._serverConfig
  }

  // On every ready of the platform. The cache jobs are scheduled once for all platforms, see App/Bot.ts.
  public async start() {
    const assetDir = memberAssetDir(this.platform.scope)
    if (!exists(assetDir)) mkDir(assetDir, { recursive: true })
    if (!this._voice.available) return
    const channels = await this._serverConfig.getActiveVoiceChannels(this.platform.scope)
    for (const { guildId, channelId } of channels) {
      this._logger.info(`Reconnecting to ${channelId}...`)
      this._voice.join({ ...this.platform.scope, guildId }, channelId)
    }
  }

  public async end() {
    await this.voice.end()
  }
}
