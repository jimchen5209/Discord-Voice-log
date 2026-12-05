import type { Client, VoiceChannel, VoiceConnection } from '@projectdysnomia/dysnomia'
import { DEFAULT_TIMEOUT_IN_MS, waitUntil } from 'async-wait-until'
import type { ILogObj, Logger } from 'tslog'
import type { AudioAsset } from '../Audio/AudioAsset'
import { DEFAULT_PLAYBACK_TIMEOUT_MS, PlaybackQueue } from '../Audio/PlaybackQueue'
import type { ChannelRef, GuildKey } from '../Platform/Scope'
import type { VoicePlayback, VoiceSession } from '../Platform/VoicePlayback'
import type { Discord } from './Discord'

export class DiscordVoicePlayback implements VoicePlayback {
  public readonly multiChannel = false
  public readonly joinTimeoutMs = DEFAULT_TIMEOUT_IN_MS
  private discord: Discord

  constructor(discord: Discord) {
    this.discord = discord
  }

  public connect(_guild: GuildKey, channelId: string): VoiceSession {
    return new DiscordVoice(this.discord, channelId)
  }

  public adoptExisting(guild: GuildKey): VoiceSession | undefined {
    const botVoice = this.discord.client.voiceConnections.get(guild.guildId)
    if (botVoice?.ready && botVoice.channelID) return new DiscordVoice(this.discord, botVoice.channelID, botVoice)
    return undefined
  }

  // An uncached channel, or one without a member list, counts as empty
  public humanCount(channel: ChannelRef): number {
    const voiceChannel = this.discord.client.getChannel(channel.channelId) as VoiceChannel | undefined
    let count = 0
    voiceChannel?.voiceMembers?.forEach((member) => {
      if (!member.bot) count++
    })
    return count
  }
}

export class DiscordVoice implements VoiceSession {
  private _init = true
  private _channelId: string
  public readonly playback: PlaybackQueue
  private client: Client
  private voice: VoiceConnection | undefined
  private logger: Logger<ILogObj>

  constructor(discord: Discord, channel: string, voice: VoiceConnection | undefined = undefined, playbackTimeoutMs = DEFAULT_PLAYBACK_TIMEOUT_MS) {
    this.playback = new PlaybackQueue((asset, signal) => this.play(asset, signal), playbackTimeoutMs)
    this.client = discord.client
    this.logger = discord.logger.getSubLogger({
      name: 'Voice',
      prefix: [`[${channel}]`]
    })

    this._channelId = channel

    if (voice?.ready) {
      this.voice = voice
      this._init = false
      this.logger.info('Using the existing voice connection')
    } else {
      this.joinVoiceChannel(channel).then((connection) => {
        this.voice = connection
        this._init = false
        if (connection) this.logger.info('Connected')
      })
    }
  }

  public switchChannel(channel: string) {
    this.destroy()

    this._channelId = channel
    this._init = true

    this.joinVoiceChannel(channel).then((connection) => {
      this.voice = connection
      this._init = false
    })
  }

  public get channelId() {
    return this._channelId
  }

  public get init() {
    return this._init
  }

  public isReady(): boolean {
    return this.voice?.ready ?? false
  }

  public destroy() {
    this.playback.clear()
    if (this.voice) {
      this.logger.info('Ending voice connection...')
      this.voice.stopPlaying()
      this.voice.removeAllListeners()
      if (this.voice.channelID) this.client.leaveVoiceChannel(this.voice.channelID)
      this.voice = undefined
    }
  }

  private async joinVoiceChannel(channelID: string): Promise<VoiceConnection | undefined> {
    this.logger.info('Connecting...')
    try {
      const connection = await this.client.joinVoiceChannel(channelID)
      connection.on('warn', (message: string) => {
        this.logger.warn(message)
      })
      connection.on('error', (err) => {
        this.logger.error(err.message, err)
      })
      connection.on('debug', (message) => this.logger.debug(message))
      connection.once('ready', () => {
        this.logger.error('Voice connection reconnected.')
        const channelId = connection.channelID
        if (channelId) {
          if (channelId !== this._channelId) {
            this._channelId = channelId
            this.logger.settings.prefix = [`[${channelId}]`]
            this.logger.warn(`Voice channel changed from ${this._channelId} to ${channelId}`)
          }
          this.switchChannel(channelId)
        }
      })
      connection.once('disconnect', (err) => {
        this.logger.error(err?.message, err)
        connection.stopPlaying()
        this.client.leaveVoiceChannel(channelID)
        this.logger.warn('Trying to reconnect in 5 seconds...')
        setTimeout(() => {
          this.joinVoiceChannel(this._channelId || channelID).then((newConnection) => {
            this.voice = newConnection
          })
        }, 5 * 1000)
      })
      return connection
    } catch (e) {
      if (e instanceof Error) {
        this.logger.error(`${e.name} - ${e.message}`, e)
      }
    }
  }

  // Always resolves: on end, on abort (playback stopped), or on failure (logged)
  public async play(asset: AudioAsset, signal?: AbortSignal): Promise<void> {
    this.logger.info(`Playing ${asset.path}`)
    try {
      await waitUntil(() => this.voice?.ready)
    } catch (error) {
      this.logger.error('Voice timed out, trying to reconnect', error)
      return
    }
    const voice = this.voice
    if (!voice || signal?.aborted) return

    await new Promise<void>((res) => {
      const finish = () => {
        voice.off('end', finish)
        signal?.removeEventListener('abort', stop)
        res()
      }
      const stop = () => {
        voice.stopPlaying()
        finish()
      }
      voice.once('end', finish)
      signal?.addEventListener('abort', stop, { once: true })
      try {
        voice.play(asset.path, { format: asset.format, inlineVolume: true })
      } catch (error) {
        this.logger.error(`Failed to play ${asset.path}`, error)
        finish()
      }
    })
  }
}
