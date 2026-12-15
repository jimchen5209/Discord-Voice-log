import type { Client, VoiceChannel, VoiceConnection } from '@projectdysnomia/dysnomia'
import { DEFAULT_TIMEOUT_IN_MS, waitUntil } from 'async-wait-until'
import type { ILogObj, Logger } from 'tslog'
import type { AudioAsset } from '../Audio/AudioAsset'
import { DEFAULT_PLAYBACK_TIMEOUT_MS, PlaybackQueue } from '../Audio/PlaybackQueue'
import type { ChannelRef, GuildKey } from '../Platform/Scope'
import type { VoicePlayback, VoiceSession } from '../Platform/VoicePlayback'
import type { Discord } from './Discord'

const RECONNECT_DELAY_MS = 5 * 1000

export class DiscordVoicePlayback implements VoicePlayback {
  public readonly multiChannel = false
  public readonly joinTimeoutMs = DEFAULT_TIMEOUT_IN_MS
  public readonly reconnectDelayMs = RECONNECT_DELAY_MS
  private discord: Discord
  // The latest session of each guild: a session given up leaves a connection that arrives late only while it is still this
  private owners = new Map<string, DiscordVoice>()

  constructor(discord: Discord) {
    this.discord = discord
  }

  public connect(guild: GuildKey, channelId: string): VoiceSession {
    return new DiscordVoice(this.discord, guild.guildId, channelId, this.owners)
  }

  public adoptExisting(guild: GuildKey): VoiceSession | undefined {
    const botVoice = this.discord.client.voiceConnections.get(guild.guildId)
    if (botVoice?.ready && botVoice.channelID) return new DiscordVoice(this.discord, guild.guildId, botVoice.channelID, this.owners, botVoice)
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
  // Bumped when the connection is torn down: a join started before then is late, and its result is not kept
  private generation = 0
  private pendingJoins = 0
  private reconnectTimer: NodeJS.Timeout | undefined
  private destroyed = false
  private guildId: string
  private owners: Map<string, DiscordVoice>
  private _channelId: string
  public readonly playback: PlaybackQueue
  private client: Client
  private voice: VoiceConnection | undefined
  private logger: Logger<ILogObj>

  constructor(
    discord: Discord,
    guildId: string,
    channel: string,
    owners: Map<string, DiscordVoice>,
    voice: VoiceConnection | undefined = undefined,
    playbackTimeoutMs = DEFAULT_PLAYBACK_TIMEOUT_MS
  ) {
    this.playback = new PlaybackQueue((asset, signal) => this.play(asset, signal), playbackTimeoutMs)
    this.client = discord.client
    this.logger = discord.logger.getSubLogger({
      name: 'Voice',
      prefix: [`[${channel}]`]
    })

    this._channelId = channel
    this.guildId = guildId
    this.owners = owners
    owners.set(guildId, this)

    if (voice?.ready) {
      this.voice = voice
      this._init = false
      this.logger.info('Using the existing voice connection')
    } else {
      this.connect(channel)
    }
  }

  public switchChannel(channel: string) {
    if (this.destroyed) return
    this.teardown()

    this._channelId = channel
    this._init = true

    this.connect(channel)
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
    this.destroyed = true
    this.teardown()
    this.releaseOwner()
  }

  private teardown() {
    this.generation++
    this._init = false
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.playback.clear()
    if (this.voice) {
      this.logger.info('Ending voice connection...')
      this.voice.stopPlaying()
      this.voice.removeAllListeners()
      if (this.voice.channelID) this.client.leaveVoiceChannel(this.voice.channelID)
      this.voice = undefined
    }
  }

  // Only once destroyed and no join is still in flight, so dropLate() can still tell whether this session is latest
  private releaseOwner() {
    if (this.destroyed && this.pendingJoins === 0 && this.owners.get(this.guildId) === this) {
      this.owners.delete(this.guildId)
    }
  }

  // Keeps the connection the join ends with, unless the session was torn down meanwhile
  private connect(channelID: string) {
    const generation = this.generation
    this.pendingJoins++
    this.joinVoiceChannel(channelID).then((connection) => {
      try {
        if (generation !== this.generation) {
          this.dropLate(connection)
          return
        }
        this.voice = connection
        this._init = false
        if (!connection) return
        this.listen(connection, channelID)
        this.logger.info('Connected')
      } finally {
        this.pendingJoins--
        this.releaseOwner()
      }
    })
  }

  // The guild has one connection, shared by every join of it: after a switch it is the new join's, and once a newer
  // session has the guild it is that one's. Left only when this session was destroyed and is still the guild's latest
  private dropLate(connection: VoiceConnection | undefined) {
    if (!connection || !this.destroyed || this.owners.get(this.guildId) !== this) return
    this.logger.warn('Leaving a voice connection that connected after the session was given up')
    this.client.closeVoiceConnection(this.guildId)
  }

  private async joinVoiceChannel(channelID: string): Promise<VoiceConnection | undefined> {
    this.logger.info('Connecting...')
    try {
      return await this.client.joinVoiceChannel(channelID)
    } catch (e) {
      if (e instanceof Error) {
        this.logger.error(`${e.name} - ${e.message}`, e)
      }
    }
  }

  private listen(connection: VoiceConnection, channelID: string) {
    const generation = this.generation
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
          const previousChannelId = this._channelId
          this._channelId = channelId
          this.logger.settings.prefix = [`[${channelId}]`]
          this.logger.warn(`Voice channel changed from ${previousChannelId} to ${channelId}`)
        }
        this.switchChannel(channelId)
      }
    })
    connection.once('disconnect', (err) => {
      this.logger.error(err?.message, err)
      // Reconnecting: not ended, so sessionsOf keeps the session; connect() or teardown() sets it back to false
      this._init = true
      connection.stopPlaying()
      connection.removeAllListeners()
      if (this.voice === connection) this.voice = undefined
      this.client.leaveVoiceChannel(channelID)
      this.logger.warn(`Trying to reconnect in ${RECONNECT_DELAY_MS / 1000} seconds...`)
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined
        // Destroyed or switched since: that teardown ended this connection's reconnect
        if (generation === this.generation) this.connect(this._channelId || channelID)
      }, RECONNECT_DELAY_MS)
    })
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
