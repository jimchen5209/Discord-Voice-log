// Turns Fluxer voice states into joins, leaves and moves of each connection. A user can have several
// connections, in one channel or in several, and each one is reported on its own. Pure: no SDK, no I/O.

export interface VoiceStateUpdate {
  guildId: string
  userId: string
  connectionId: string
  // null when the connection left
  channelId: string | null
  selfStream?: boolean
  // Only goes up for the participant, but a leave keeps the version of the connection's last state.
  // A live connection ignores older versions; an ended one also ignores its own, so it cannot come back.
  version?: number
}

// One connection's change: left the channel it was in, entered a channel, or both
export interface PresenceDelta {
  guildId: string
  userId: string
  connectionId: string
  left?: string
  entered?: string
}

// One connection's screen share toggle inside the same channel
export interface StreamDelta {
  guildId: string
  userId: string
  connectionId: string
  channelId: string
  streaming: boolean
}

export type VoiceStateDelta = { kind: 'presence'; delta: PresenceDelta } | { kind: 'stream'; delta: StreamDelta }

interface Connection {
  userId: string
  channelId: string
  selfStream: boolean
  version?: number
}

// How long the version of an ended connection is kept, so a late update cannot bring it back
const ENDED_TTL_MS = 10 * 60 * 1000

export class VoicePresenceTracker {
  // guildId -> connectionId -> connection
  private guilds = new Map<string, Map<string, Connection>>()
  // `${guildId}:${connectionId}` -> last version and when it ended
  private ended = new Map<string, { version: number; at: number }>()

  // A snapshot (Guild Create or Guild Sync): replaces what is known for the guild and reports nothing,
  // so the people already in voice are not announced again
  public rebaseline(guildId: string, states: VoiceStateUpdate[]) {
    const connections = new Map<string, Connection>()
    for (const state of states) {
      if (state.channelId === null) continue
      connections.set(state.connectionId, { userId: state.userId, channelId: state.channelId, selfStream: state.selfStream === true, version: state.version })
    }
    this.guilds.set(guildId, connections)
  }

  // The guild was lost or became unavailable: nothing is known until the next snapshot
  public forget(guildId: string) {
    this.guilds.delete(guildId)
  }

  // Channels the user has at least one connection in
  public channelsOf(guildId: string, userId: string): string[] {
    return [...this.countChannels(guildId, userId).keys()]
  }

  // Users with at least one connection in the channel; undefined when the guild is not known (no snapshot yet, or lost)
  public usersIn(guildId: string, channelId: string): string[] | undefined {
    const connections = this.guilds.get(guildId)
    if (!connections) return undefined
    const users = new Set<string>()
    for (const connection of connections.values()) {
      if (connection.channelId === channelId) users.add(connection.userId)
    }
    return [...users]
  }

  // How many connections the user has in the channel
  public connectionsIn(guildId: string, userId: string, channelId: string): number {
    return this.countChannels(guildId, userId).get(channelId) ?? 0
  }

  // Connections the user has in the guild, with the channel each one is in
  public connectionsOf(guildId: string, userId: string): { connectionId: string; channelId: string }[] {
    return [...(this.guilds.get(guildId) ?? [])]
      .filter(([, connection]) => connection.userId === userId)
      .map(([connectionId, connection]) => ({ connectionId, channelId: connection.channelId }))
  }

  // Undefined when neither channel nor stream state changed: a duplicate, a stale update, a mute,
  // or the end of a connection that was never seen; also for a guild without a snapshot
  public apply(update: VoiceStateUpdate, now = Date.now()): VoiceStateDelta | undefined {
    this.pruneEnded(now)
    const { guildId, userId, connectionId, channelId, version } = update
    // Unknown until its next snapshot (rebaseline): a change on top of a partial state would be reported wrong
    const connections = this.guilds.get(guildId)
    if (!connections) return
    const endedKey = `${guildId}:${connectionId}`
    const previous = connections.get(connectionId)
    if (version !== undefined) {
      if (previous?.version !== undefined && version < previous.version) return
      const ended = previous ? undefined : this.ended.get(endedKey)
      if (ended && version <= ended.version) return
    } else if (!previous && this.ended.has(endedKey)) {
      // Without a version, a late update cannot be told from a new one: an ended connection stays ended (until ENDED_TTL_MS)
      return
    }
    // An update that omits selfStream keeps the connection's previous stream state
    const nextStream = update.selfStream ?? previous?.selfStream ?? false

    if (channelId === null) {
      connections.delete(connectionId)
      if (version !== undefined) this.ended.set(endedKey, { version, at: now })
    } else {
      connections.set(connectionId, { userId, channelId, selfStream: nextStream, version })
      this.ended.delete(endedKey)
    }

    if (channelId !== (previous?.channelId ?? null)) {
      return { kind: 'presence', delta: { guildId, userId, connectionId, left: previous?.channelId, entered: channelId ?? undefined } }
    }
    if (previous && channelId !== null && previous.selfStream !== nextStream) {
      return { kind: 'stream', delta: { guildId, userId, connectionId, channelId, streaming: nextStream } }
    }
  }

  private countChannels(guildId: string, userId: string) {
    const counts = new Map<string, number>()
    for (const connection of this.guilds.get(guildId)?.values() ?? []) {
      if (connection.userId === userId) counts.set(connection.channelId, (counts.get(connection.channelId) ?? 0) + 1)
    }
    return counts
  }

  private pruneEnded(now: number) {
    for (const [key, { at }] of this.ended) {
      if (now - at > ENDED_TTL_MS) this.ended.delete(key)
    }
  }
}
