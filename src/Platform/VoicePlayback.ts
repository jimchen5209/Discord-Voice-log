import type { PlaybackQueue } from '../Audio/PlaybackQueue'
import type { ChannelRef, GuildKey } from './Scope'

export interface VoiceSession {
  readonly channelId: string
  readonly playback: PlaybackQueue
  // True while connecting (at first, or after switchChannel); false once connected or failed
  readonly init: boolean
  isReady(): boolean
  switchChannel(channelId: string): void
  destroy(): void
}

export interface VoicePlayback {
  // True when the bot can be in several voice channels of one guild at once (one session per channel);
  // false: one session per guild, moved with switchChannel
  readonly multiChannel: boolean
  // How long a join may take before it is given up
  readonly joinTimeoutMs: number
  // Delay a session waits before reconnecting on its own; added to joinTimeoutMs when join() reuses a reconnecting session
  readonly reconnectDelayMs?: number
  connect(guild: GuildKey, channelId: string): VoiceSession
  // A ready connection the platform already has in the guild
  adoptExisting(guild: GuildKey): VoiceSession | undefined
  // Members in the channel that are not bots; undefined when the bot cannot tell
  humanCount(channel: ChannelRef): number | undefined
}
