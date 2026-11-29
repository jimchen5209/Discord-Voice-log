import { Client, Events, type Guild, GuildMember, type Message, PermissionFlags, Routes, type Logger as SdkLogger } from '@fluxerjs/core'
import type { ILogObj, Logger } from 'tslog'
import type { FluxerInstanceConfig } from '../Config/Types'
import type { CommandReply, CommandRequest } from '../Platform/Command'
import type { PlatformRuntime } from '../Platform/Runtime'
import type { GuildKey, PlatformScope } from '../Platform/Scope'
import type { ConnectionView, MemberView, MessageView, VoicePresenceChange, VoiceStreamChange } from '../Platform/Views'
import type { Lang } from '../Shared/Lang'
import { discoverInstance, InstanceConfigError, isTrustedEndpoint } from './Discovery'
import { fluxerGuild, toChannelView, toFluxerEmbed, toMemberView, toMessageView } from './Mapping'
import { genHelpEmbed, isCommand, parseCommand } from './MentionCommand'
import { type PresenceDelta, type StreamDelta, VoicePresenceTracker, type VoiceStateUpdate } from './Presence'
import { FluxerTextOutput } from './TextOutput'
import { FluxerVoicePlayback } from './Voice/Playback'

// Events the bot never uses, so Fluxer does not send them
const IGNORED_EVENTS = ['TYPING_START', 'MESSAGE_REACTION_ADD', 'MESSAGE_REACTION_REMOVE']

// The Fluxer app switches channels by ending the connection and opening a new one in the same gateway session,
// 0.7 to 1.4 seconds later (measured). The leave carries nothing that tells it from a real leave, so it is held
// this long; a join from that session that follows is reported as one move of that connection as soon as it
// arrives. A slower switch is a leave and a join. Bots are not held: they do not use the app, and a bot that
// leaves and joins again within the grace meant it.
const SWITCH_GRACE_MS = 1500

// The voice state fields this runtime reads, as sent by the gateway
interface WireVoiceState {
  // biome-ignore lint/style/useNamingConvention: Fluxer field name
  guild_id?: string | null
  // biome-ignore lint/style/useNamingConvention: Fluxer field name
  channel_id: string | null
  // biome-ignore lint/style/useNamingConvention: Fluxer field name
  user_id: string
  // biome-ignore lint/style/useNamingConvention: Fluxer field name
  connection_id?: string | null
  // biome-ignore lint/style/useNamingConvention: Fluxer field name
  session_id?: string | null
  // biome-ignore lint/style/useNamingConvention: Fluxer field name
  is_mobile?: boolean
  // biome-ignore lint/style/useNamingConvention: Fluxer field name
  self_stream?: boolean
  version?: number
  // The participant's member object, with its user; only the fields this runtime checks are listed
  member?: { user?: { username?: string; bot?: boolean } } | null
}

// A connection's change with what is needed to report it
interface ConnectionChange {
  delta: PresenceDelta
  connection: ConnectionView
  payload: WireVoiceState['member']
}

interface ConnectionStreamChange {
  delta: StreamDelta
  connection: ConnectionView
  payload: WireVoiceState['member']
}

// A leave waiting to see whether a join from the same session follows, see SWITCH_GRACE_MS
interface PendingLeave {
  change: ConnectionChange
  timer: NodeJS.Timeout
  // When the leave arrived, to log how long a switch took
  at: number
}

type GuildMemberData = ConstructorParameters<typeof GuildMember>[1]

function toUpdate(guildId: string, state: WireVoiceState): VoiceStateUpdate | undefined {
  // Without a connection id the update cannot be told apart from the user's other connections
  if (!state.user_id || !state.connection_id) return undefined
  return {
    guildId,
    userId: state.user_id,
    connectionId: state.connection_id,
    channelId: state.channel_id ?? null,
    selfStream: state.self_stream === true,
    version: state.version
  }
}

// Warnings and errors of the SDK go to this runtime's log
function sdkLogger(logger: Logger<ILogObj>): SdkLogger {
  const withFields = (fields: object | undefined) => (fields ? [fields] : [])
  return {
    level: 'warn',
    error: (message, fields) => logger.error(message, ...withFields(fields)),
    warn: (message, fields) => logger.warn(message, ...withFields(fields)),
    info: (message, fields) => logger.info(message, ...withFields(fields)),
    debug: (message, fields) => logger.debug(message, ...withFields(fields)),
    child: () => sdkLogger(logger)
  }
}

// The SDK fetches /gateway/bot on every connect and reconnect and sends the token in IDENTIFY to the URL it gets.
// Each answer is checked where the SDK reads it; isRetryable: false makes the SDK give up instead of retrying.
function guardGateway(client: Client, origin: string) {
  const rest = client.rest
  const get = rest.get.bind(rest)
  rest.get = (async (route: string, options?: Parameters<typeof get>[1]) => {
    const result = await get(route, options)
    if (route.split('?')[0] === Routes.gatewayBot()) {
      const url = (result as { url?: unknown } | null)?.url
      if (typeof url !== 'string' || !isTrustedEndpoint(url, origin, 'wss:')) {
        throw Object.assign(new InstanceConfigError(`Gateway ${JSON.stringify(url)} must be a wss:// URL on ${new URL(origin).hostname} or a subdomain`), {
          isRetryable: false
        })
      }
    }
    return result
  }) as typeof rest.get
}

// One Fluxer instance, official or self-hosted. Voice playback is experimental: only with `voice: true` on an instance
// that has voice, and set from start(), so voice is undefined before that.
export class Fluxer implements PlatformRuntime {
  public readonly scope: PlatformScope
  public readonly logger: Logger<ILogObj>
  public readonly text: FluxerTextOutput
  private _voice: FluxerVoicePlayback | undefined
  private instance: FluxerInstanceConfig
  private lang: Lang
  private ttsProviderIds: string[]
  private client: Client | undefined
  private tracker = new VoicePresenceTracker()
  // Voice changes are reported in the order they happened, though members may have to be fetched
  private presenceQueue: Promise<void> = Promise.resolve()
  // `${guildId}:${userId}` -> a leave held for SWITCH_GRACE_MS, see onVoiceState
  private pendingLeaves = new Map<string, PendingLeave>()
  // Set while a Guild Create carrying voice states is handled, see listen()
  private syncedGuildId: string | undefined
  private ready = false
  private readyHandlers: (() => void)[] = []
  private messageHandler: ((message: MessageView) => void) | undefined
  private presenceHandler: ((change: VoicePresenceChange) => void) | undefined
  private streamHandler: ((change: VoiceStreamChange) => void) | undefined
  private commandHandler: ((request: CommandRequest) => Promise<void>) | undefined

  // lang and ttsProviderIds are listed in the help reply
  constructor(instance: FluxerInstanceConfig, mainLogger: Logger<ILogObj>, lang: Lang, ttsProviderIds: string[]) {
    this.instance = instance
    this.scope = { platform: 'fluxer', instanceId: instance.id }
    this.logger = mainLogger.getSubLogger({ name: `Fluxer:${instance.id}` })
    this.lang = lang
    this.ttsProviderIds = ttsProviderIds
    this.text = new FluxerTextOutput(() => this.client, this.logger)
  }

  public selfUserId() {
    return this.client?.user?.id ?? ''
  }

  public get voice() {
    return this._voice
  }

  public onReady(handler: () => void) {
    this.readyHandlers.push(handler)
  }

  public onMessage(handler: (message: MessageView) => void) {
    this.messageHandler = handler
  }

  public onVoicePresence(handler: (change: VoicePresenceChange) => void) {
    this.presenceHandler = handler
  }

  public onVoiceStream(handler: (change: VoiceStreamChange) => void) {
    this.streamHandler = handler
  }

  public onCommand(handler: (request: CommandRequest) => Promise<void>) {
    this.commandHandler = handler
  }

  // Discovery, then login. The token only goes to the API and gateway under the configured origin, see guardGateway.
  public async start() {
    const origin = this.instance.origin
    const endpoints = await discoverInstance(origin)
    this.logger.info(`Instance ${origin}: API ${endpoints.apiPublic}, api_code_version ${endpoints.apiCodeVersion}`)
    if (endpoints.apiCodeVersion !== 1) this.logger.warn(`api_code_version ${endpoints.apiCodeVersion} is untested; this version was written for 1`)
    if (this.instance.voice && !endpoints.voiceEnabled) this.logger.warn('voice is on, but the instance has no voice: voice stays off')
    else if (!this.instance.voice && endpoints.voiceEnabled) this.logger.info('The instance has voice; set "voice": true on it to try voice playback (experimental)')

    const client = new Client({
      // biome-ignore lint/style/useNamingConvention: Fluxer field name
      instance: { api: endpoints.apiPublic, api_public: endpoints.apiPublic, ...(endpoints.media ? { media: endpoints.media } : {}) },
      suppressIntentWarning: true,
      ignoredEvents: IGNORED_EVENTS,
      // Ready after every guild's snapshot, so the voice states are known before anything is reported
      waitForGuilds: true,
      defaultReplyPing: false,
      gatewayDebug: false,
      logger: sdkLogger(this.logger)
    })
    this.client = client
    this.listen(client)
    guardGateway(client, origin)
    if (this.instance.voice && endpoints.voiceEnabled) {
      this.logger.warn('Voice playback is experimental: it uses the current LiveKit voice, which Fluxer is replacing')
      this._voice = new FluxerVoicePlayback(client, this.tracker, this.logger)
    }
    try {
      await client.login(this.instance.botToken)
    } catch (error) {
      this.client = undefined
      this._voice?.dispose()
      this._voice = undefined
      await client.destroy().catch(() => undefined)
      throw error
    }
  }

  public async stop() {
    const client = this.client
    if (!client) return
    this.logger.info('Logging out...')
    this.client = undefined
    this._voice?.dispose()
    this._voice = undefined
    for (const pending of this.pendingLeaves.values()) clearTimeout(pending.timer)
    this.pendingLeaves.clear()
    await client.destroy()
  }

  private listen(client: Client) {
    client.on(Events.Ready, () => {
      this.logger.info(`Logged in as ${client.user?.username} (${client.user?.id})`)
      if (this.ready) return
      this.ready = true
      for (const handler of this.readyHandlers) handler()
    })
    client.on(Events.Error, (error) => this.logger.error(error))
    client.on(Events.ShardError, (shardId, error) => this.logger.error(`Gateway shard ${shardId}:`, error))
    client.on(Events.ShardDisconnect, (shardId, code) => this.logger.warn(`Gateway shard ${shardId} disconnected (${code})`))

    // A Guild Create or Guild Sync with voice states sends this first; Guild Create then sends GuildAvailable or GuildCreate
    // in the same handler. One without voice states sends only the latter, which then means nobody is in voice.
    client.on(Events.VoiceStatesSync, ({ guildId, voiceStates }) => {
      this.dropPendingLeaves(guildId)
      this.tracker.rebaseline(
        guildId,
        voiceStates.flatMap((state) => toUpdate(guildId, state) ?? [])
      )
      this.syncedGuildId = guildId
      queueMicrotask(() => {
        this.syncedGuildId = undefined
      })
    })
    const snapshot = (guild: Guild) => {
      if (this.syncedGuildId === guild.id) return
      this.dropPendingLeaves(guild.id)
      this.tracker.rebaseline(guild.id, [])
    }
    client.on(Events.GuildAvailable, snapshot)
    client.on(Events.GuildCreate, snapshot)
    // Unknown until the next Guild Create: no change is reported for a guild the bot cannot see
    const forget = (guild: Guild) => {
      this.dropPendingLeaves(guild.id)
      this.tracker.forget(guild.id)
    }
    client.on(Events.GuildUnavailable, forget)
    client.on(Events.GuildDelete, forget)

    client.on(Events.VoiceStateUpdate, (state) => this.onVoiceState(client, state))
    client.on(Events.MessageCreate, (message) => this.onMessageCreate(client, message))
  }

  private onVoiceState(client: Client, state: WireVoiceState) {
    this.logger.debug(
      `Raw voice state: guild ${state.guild_id ?? '-'} user ${state.user_id} session ${state.session_id ?? '-'} connection ${state.connection_id ?? '-'} channel ${state.channel_id ?? '-'} version ${state.version ?? '-'}${state.is_mobile ? ' mobile' : ''}${state.self_stream ? ' stream' : ''}`
    )
    // Calls have no guild
    if (!state.guild_id) return
    const update = toUpdate(state.guild_id, state)
    if (!update) return
    const result = this.tracker.apply(update)
    if (!result) return
    if (result.kind === 'stream') {
      const connection: ConnectionView = { id: result.delta.connectionId, mobile: state.is_mobile === true }
      this.queueStream(client, { delta: result.delta, connection, payload: state.member })
      return
    }
    const delta = result.delta
    // Counted now, as the report can be held (see SWITCH_GRACE_MS) while other connections change
    const others = (channelId: string | undefined) =>
      channelId !== undefined && this.tracker.connectionsIn(delta.guildId, delta.userId, channelId) > (channelId === delta.entered ? 1 : 0)
    const connection: ConnectionView = { id: delta.connectionId, mobile: state.is_mobile === true, othersInLeft: others(delta.left), othersInEntered: others(delta.entered) }
    const change: ConnectionChange = { delta, connection, payload: state.member }
    // Connections of one session follow each other in a switch; without a session id, the connection stands alone
    const key = `${delta.guildId}:${delta.userId}:${state.session_id ?? `connection:${delta.connectionId}`}`
    const pending = this.pendingLeaves.get(key)
    if (pending) {
      clearTimeout(pending.timer)
      this.pendingLeaves.delete(key)
      // A join into another channel completes a switch, reported with the connection id before and after;
      // anything else reports the held leave first
      if (delta.entered && !delta.left && delta.entered !== pending.change.delta.left) {
        // Logged to tune SWITCH_GRACE_MS: how long the app took to switch
        this.logger.debug(
          `User ${delta.userId} session ${state.session_id ?? '-'} switched ${this.channelLabel(client, delta.guildId, pending.change.delta.left)} -> ${this.channelLabel(client, delta.guildId, delta.entered)} in ${Date.now() - pending.at} ms (connection ${pending.change.connection.id} -> ${delta.connectionId})`
        )
        this.queuePresence(client, {
          ...change,
          delta: { ...delta, left: pending.change.delta.left },
          connection: { ...change.connection, previousId: pending.change.connection.id, othersInLeft: pending.change.connection.othersInLeft }
        })
        return
      }
      this.queuePresence(client, pending.change)
    }
    const bot = state.member?.user?.bot ?? client.guilds.get(delta.guildId)?.members.get(delta.userId)?.user.bot
    if (delta.left && !delta.entered && !bot) {
      const timer = setTimeout(() => {
        this.pendingLeaves.delete(key)
        this.logger.debug(`User ${delta.userId} session ${state.session_id ?? '-'} connection ${delta.connectionId}: no join within ${SWITCH_GRACE_MS} ms, reported as a leave`)
        this.queuePresence(client, change)
      }, SWITCH_GRACE_MS)
      this.pendingLeaves.set(key, { change, timer, at: Date.now() })
      this.logger.debug(
        `User ${delta.userId} session ${state.session_id ?? '-'} connection ${delta.connectionId} left ${this.channelLabel(client, delta.guildId, delta.left)}, held ${SWITCH_GRACE_MS} ms for a switch`
      )
      return
    }
    this.queuePresence(client, change)
  }

  // A snapshot replaces what was known of the guild: a leave held from before would report a user who may be back in voice
  private dropPendingLeaves(guildId: string) {
    for (const [key, pending] of this.pendingLeaves) {
      if (pending.change.delta.guildId !== guildId) continue
      clearTimeout(pending.timer)
      this.pendingLeaves.delete(key)
    }
  }

  private channelLabel(client: Client, guildId: string, channelId: string | undefined) {
    if (!channelId) return '-'
    const name = toChannelView(client, fluxerGuild(this.scope, guildId), channelId)?.name ?? '?'
    return `${name} (${channelId})`
  }

  private queuePresence(client: Client, change: ConnectionChange) {
    this.presenceQueue = this.presenceQueue
      .then(() => this.reportPresence(client, change))
      .catch((error) => {
        this.logger.error('Failed to report a voice change:', error)
      })
  }

  private queueStream(client: Client, change: ConnectionStreamChange) {
    this.presenceQueue = this.presenceQueue
      .then(() => this.reportStream(client, change))
      .catch((error) => {
        this.logger.error('Failed to report a voice stream change:', error)
      })
  }

  // The member in the voice state first, as it is still there when the user has just left or been removed from the guild;
  // then the cache, then the API. When none has the user, the change is still reported, with the user id as the name.
  private async resolveMember(guild: Guild, userId: string, payload: WireVoiceState['member']): Promise<MemberView> {
    if (payload?.user?.username) return toMemberView(this.scope, new GuildMember(guild.client, payload as GuildMemberData, guild))
    const cached = guild.members.get(userId)
    // Members from the first Guild Create have only an id
    if (cached?.user.username) return toMemberView(this.scope, cached)
    try {
      return toMemberView(this.scope, await guild.members.fetch(userId))
    } catch (error) {
      this.logger.warn(`Cannot fetch member ${userId} of guild ${guild.id}, reported by id:`, error)
      return { scope: fluxerGuild(this.scope, guild.id), userId, username: userId, displayName: userId }
    }
  }

  private async reportPresence(client: Client, { delta, connection, payload }: ConnectionChange) {
    if (!this.presenceHandler) return
    const guild = client.guilds.get(delta.guildId)
    if (!guild) return
    const key = fluxerGuild(this.scope, guild.id)
    // A channel the bot cannot see has no name; that side is left out
    const left = delta.left ? toChannelView(client, key, delta.left) : undefined
    const entered = delta.entered ? toChannelView(client, key, delta.entered) : undefined
    if (!left && !entered) return
    const member = await this.resolveMember(guild, delta.userId, payload)
    this.presenceHandler({ member, guildName: guild.name, left, entered, connection })
  }

  private async reportStream(client: Client, { delta, connection, payload }: ConnectionStreamChange) {
    if (!this.streamHandler) return
    const guild = client.guilds.get(delta.guildId)
    if (!guild) return
    const key = fluxerGuild(this.scope, guild.id)
    const channel = toChannelView(client, key, delta.channelId)
    if (!channel) return
    const member = await this.resolveMember(guild, delta.userId, payload)
    this.streamHandler({ member, guildName: guild.name, channel, streaming: delta.streaming, connection })
  }

  private onMessageCreate(client: Client, message: Message) {
    if (!message.guildId) return
    const guild = fluxerGuild(this.scope, message.guildId)
    if (isCommand(message.content, client.user?.id ?? '')) {
      this.onCommandMessage(client, guild, message).catch((error) => this.logger.error('Command failed:', error))
      return
    }
    this.messageHandler?.(toMessageView(client, guild, message))
  }

  private async onCommandMessage(client: Client, key: GuildKey, message: Message) {
    if (message.author.bot || message.webhookId) return
    const parsed = parseCommand(message.content, client.user?.id ?? '')
    if (!parsed) return
    const reply = toReply(message)
    if (parsed.kind !== 'command') {
      const languages = this.lang.entries().map(([id, value]): [string, string] => [id, value.displayName])
      await reply.send([genHelpEmbed(`@${client.user?.username ?? 'bot'}`, languages, this.ttsProviderIds, parsed.kind === 'invalid' ? parsed.error : undefined)])
      return
    }
    if (!this.commandHandler) {
      this.logger.warn(`No handler for ${parsed.name}, ignored`)
      return
    }
    const guild = client.guilds.get(key.guildId)
    if (!guild) return
    // Fetched, not cached, so roles are current; a member that cannot be fetched is ignored as on Discord
    let member: GuildMember
    try {
      member = await guild.members.fetch(message.author.id)
    } catch (error) {
      this.logger.warn(`Cannot fetch member ${message.author.id} of guild ${guild.id}:`, error)
      return
    }
    await this.commandHandler({
      name: parsed.name,
      options: parsed.options,
      guild: key,
      operator: toMemberView(this.scope, member),
      channelId: message.channelId,
      operatorVoiceChannels: () => this.tracker.channelsOf(guild.id, member.id),
      // Guild-level permission (owner and Administrator included), without channel overwrites, as on Discord
      access: { manageMessages: member.permissions.has(PermissionFlags.ManageMessages), botAdmin: this.instance.admins.includes(member.id) },
      reply
    })
  }
}

// Fluxer has no private replies: every reply is a public reply to the command, private or not.
// Replies only carry results and errors, never settings that are secret.
function toReply(message: Message): CommandReply {
  return {
    async send(embeds) {
      const sent = await message.reply({ embeds: embeds.map(toFluxerEmbed), ping: false })
      return {
        async edit(edited) {
          await sent.edit({ embeds: edited.map(toFluxerEmbed) })
        }
      }
    }
  }
}
